/**
 * Diff computation for the edit-approval gate.
 *
 * Given a pi `tool_call` event input for `edit` or `write`, produce a unified
 * diff of the disk file vs the post-edit content. Used to render a preview
 * in the TUI and to send to Neovim for the floating approval prompt.
 */

import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, posix, resolve, win32 } from "node:path";
import { fileURLToPath } from "node:url";
import { generateUnifiedPatch } from "@earendil-works/pi-coding-agent";
import type { ApprovalTool } from "./protocol.js";

/** Maximum diff length (bytes) before we truncate. */
const DIFF_MAX_BYTES = 32 * 1024;

/** Maximum number of diff lines before we truncate. */
const DIFF_MAX_LINES = 200;

/** Marker appended when output is capped. */
const TRUNCATION_MARKER = "[… diff truncated …]";

/** Marker appended when one or more edit hunks had no exact match on disk. */
const UNMATCHED_HUNK_MARKER = (n: number) =>
	`[preview: ${n} hunk${n !== 1 ? "s" : ""} not matched]`;

export interface BuildDiffResult {
	path: string;
	diff: string;
}

/** Inputs the gate cares about from a pi tool_call event. */
export type EditInput = {
	path: string;
	edits?: Array<{ oldText: string; newText: string }>;
	oldText?: string;
	newText?: string;
};
export type WriteInput = { path: string; content: string };
export type DiffInput = EditInput | WriteInput;

/**
 * Mirrors pi 1.11.0 dist/utils/paths.js `normalizeWindowsShellPath`: converts
 * Git Bash, MSYS, Cygwin, and WSL drive paths to native Windows form.
 */
function normalizeWindowsShellPath(filePath: string): string {
	if (
		!filePath.startsWith("/") ||
		filePath.startsWith("//") ||
		filePath.includes("\\")
	)
		return filePath;
	const match = filePath.match(/^\/(?:mnt\/|cygdrive\/)?([a-z])(?:\/(.*))?$/i);
	if (!match) return filePath;
	const suffix = match[2]?.replaceAll("/", "\\");
	return `${match[1].toUpperCase()}:\\${suffix ?? ""}`;
}

/**
 * Mirrors pi 1.11.0 dist/utils/paths.js `normalizePath`: shell path conversion
 * on win32, tilde expansion (`~/` always, `~\` on win32), then `file://` URL
 * decoding. Leading `@` and Unicode spaces stay as written.
 */
export function normalizePath(path: string): string {
	const normalized =
		process.platform === "win32" ? normalizeWindowsShellPath(path) : path;
	const home = homedir();
	if (normalized === "~") return home;
	if (
		normalized.startsWith("~/") ||
		(process.platform === "win32" && normalized.startsWith("~\\"))
	)
		return join(home, normalized.slice(2));
	if (/^file:\/\//.test(normalized)) return fileURLToPath(normalized);
	return normalized;
}

/**
 * Mirrors pi 1.11.0 dist/utils/paths.js `getPathComparisonKey`: the resolved
 * absolute path, case-folded on win32. Reads `process.platform` at call time so
 * tests can simulate Windows.
 */
export function getPathComparisonKey(path: string): string {
	const pathApi = process.platform === "win32" ? win32 : posix;
	const resolvedPath = pathApi.resolve(path);
	return pathApi === win32 ? resolvedPath.toLowerCase() : resolvedPath;
}

/**
 * Unicode space variants pi's edit lookup may spell a path with, collapsed
 * to plain spaces. Mirrors `UNICODE_SPACES` in pi 1.11.0
 * dist/core/tools/path-utils.js (`forms`).
 */
const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;
const NARROW_NO_BREAK_SPACE = "\u202F";

/**
 * `path` and the spellings macOS gives names a model types otherwise: a
 * narrow no-break space before AM/PM in screenshot names, decomposed (NFD)
 * accents, and a curly apostrophe. NFD is only looked up, never written.
 * Mirrors `variants()` in pi 1.11.0 dist/core/tools/path-utils.js.
 */
function variants(path: string): string[] {
	const decomposed = path.normalize("NFD");
	return [
		path,
		path.replace(/ (AM|PM)\./gi, `${NARROW_NO_BREAK_SPACE}$1.`),
		decomposed,
		path.replace(/'/g, "\u2019"),
		decomposed.replace(/'/g, "\u2019"),
	];
}

/**
 * `path`'s variants, then those of `path` with its Unicode spaces as plain
 * ones — the order pi's edit lookup tries. Mirrors `forms()` in pi 1.11.0
 * dist/core/tools/path-utils.js.
 */
function forms(path: string): string[] {
	return [...variants(path), ...variants(path.replace(UNICODE_SPACES, " "))];
}

/**
 * The cased access/display path: realpath when the entry resolves, the
 * resolved path otherwise. Never case-fold: pi's own doc says the
 * comparison key is "Use only for comparison, never for display or
 * filesystem access" (dist/utils/paths.js).
 */
function accessPath(abs: string): string {
	try {
		return realpathSync(abs);
	} catch {
		return abs;
	}
}

/**
 * Canonicalize `input.path` to pi's own file identity: `normalizePath`,
 * resolve against the normalized `cwd` (absolute inputs included), then the
 * cased access path (realpath when the entry exists, resolved path on
 * ENOENT). The result is for access and display; identity comparisons (the
 * gate's per-file memory, src/approval.ts) go through `getPathComparisonKey`.
 *
 * `lookupExisting` (the `edit` tool) mirrors pi's `readCandidates`
 * (pi 1.11.0 dist/core/tools/path-utils.js): as-written first, then the
 * macOS spelling variants, then the path with its Unicode spaces as plain
 * ones — the first candidate whose `lstat` entry resolves wins (a dangling
 * symlink is an entry), a probe error other than ENOENT stops the search and
 * the gate keys the as-written candidate — a deliberate choice; pi's
 * `findExisting` instead fails with the errored candidate (`kind: "failed"`),
 * and the as-written one is the fallback when none exists. A `file://` URL is
 * decoded before the
 * variants run; pi varies the URL's decoded path name-by-name, which yields
 * the same absolute decoded candidates as varying the decoded path here.
 * `write` keys the path as written (pi's write tool takes it as given).
 */
function canonicalPath(
	path: string,
	cwd: string,
	lookupExisting: boolean,
): string {
	const normalizedCwd = normalizePath(cwd);
	const toAbs = (spelling: string): string => {
		const normalized = normalizePath(spelling);
		return isAbsolute(normalized)
			? resolve(normalized)
			: resolve(normalizedCwd, normalized);
	};
	if (!lookupExisting) return accessPath(toAbs(path));
	const base = /^file:\/\//.test(path) ? fileURLToPath(path) : path;
	let first: string | undefined;
	for (const spelling of forms(base)) {
		const abs = toAbs(spelling);
		if (first === undefined) first = abs;
		try {
			lstatSync(abs);
			return accessPath(abs);
		} catch (error) {
			// pi 1.11.0 `isAbsence` (dist/core/tools/path-utils.js) treats only
			// ENOENT as absence; other errors (ENOTDIR, EACCES, …) stop the lookup.
			if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
			break;
		}
	}
	return accessPath(first ?? toAbs(path));
}

/**
 * Read the current file content from disk. Returns "" if the file does not
 * exist (matches pi's edit tool semantics for "new file"). Returns null on
 * other fs errors (EISDIR, EACCES, …) so the gate skips preview and lets the
 * tool itself surface the real error.
 */
function readDiskFile(absPath: string): string | null {
	if (!existsSync(absPath)) return "";
	try {
		return readFileSync(absPath, "utf-8");
	} catch {
		return null;
	}
}

/**
 * Apply each edit to `content` via exact split/join replacement. If an
 * `oldText` is not found in the file, skip it and count it as unmatched.
 * Returns the new content and the number of skipped hunks.
 *
 * Accepts the canonical `edits[]` array and the legacy top-level
 * `{ oldText, newText }` shape (both supported by pi's edit tool today).
 */
function applyEdits(
	content: string,
	edits: Array<{ oldText: string; newText: string }>,
): { newContent: string; unmatched: number } {
	let result = content;
	let unmatched = 0;
	for (const edit of edits) {
		const idx = result.indexOf(edit.oldText);
		if (idx === -1) {
			unmatched++;
			continue;
		}
		result =
			result.slice(0, idx) +
			edit.newText +
			result.slice(idx + edit.oldText.length);
	}
	return { newContent: result, unmatched };
}

/**
 * Normalize a `edit` input to a single `edits[]` array.
 * Handles both canonical and legacy top-level shapes.
 */
function normalizeEditInput(input: EditInput): Array<{
	oldText: string;
	newText: string;
}> {
	if (Array.isArray(input.edits) && input.edits.length > 0) return input.edits;
	if (typeof input.oldText === "string" && typeof input.newText === "string") {
		return [{ oldText: input.oldText, newText: input.newText }];
	}
	return [];
}

/**
 * Cap the diff at N lines / N bytes with a marker. Operates on a string and
 * returns the capped string. If the diff fits, it is returned unchanged.
 */
function capDiff(diff: string): string {
	const lines = diff.split("\n");
	if (lines.length <= DIFF_MAX_LINES && diff.length <= DIFF_MAX_BYTES) {
		return diff;
	}
	const truncatedLines = lines.slice(0, DIFF_MAX_LINES).join("\n");
	if (truncatedLines.length > DIFF_MAX_BYTES) {
		return `${truncatedLines.slice(0, DIFF_MAX_BYTES)}\n${TRUNCATION_MARKER}\n`;
	}
	return `${truncatedLines}\n${TRUNCATION_MARKER}\n`;
}

/**
 * Build the unified diff for a tool call.
 *
 * Returns `null` if `toolName` is not `edit`/`write`, if `input.path` is
 * missing, or if `write` input lacks `content`. For `edit`, returns `null`
 * if the input has no usable edits AND the file does not exist on disk
 * (nothing meaningful to preview).
 */
export async function buildDiff(
	toolName: ApprovalTool,
	input: DiffInput,
	cwd: string,
): Promise<BuildDiffResult | null> {
	if (typeof input?.path !== "string" || input.path.length === 0) return null;

	const absPath = canonicalPath(input.path, cwd, toolName === "edit");

	if (toolName === "write") {
		const write = input as WriteInput;
		if (typeof write.content !== "string") return null;
		const oldContent = readDiskFile(absPath);
		// Unreadable target (directory, permissions) → no preview; the tool
		// fails upstream with the authoritative error.
		if (oldContent === null) return null;
		const diff = generateUnifiedPatch(absPath, oldContent, write.content);
		return { path: absPath, diff: capDiff(diff) };
	}

	// edit
	const edits = normalizeEditInput(input as EditInput);
	const oldContent = readDiskFile(absPath);
	if (oldContent === null) return null;
	const { newContent, unmatched } = applyEdits(oldContent, edits);

	// Nothing to preview: missing edits AND no existing file → skip the
	// approval widget entirely (the tool call itself will fail upstream).
	if (edits.length === 0 && oldContent === "") return null;

	let diff = generateUnifiedPatch(absPath, oldContent, newContent);
	if (unmatched > 0) {
		diff = `${diff}\n${UNMATCHED_HUNK_MARKER(unmatched)}\n`;
	}
	return { path: absPath, diff: capDiff(diff) };
}
