# Changelog

## [1.4.3]

- The edit-approval gate keys file identity on pi 1.11.0's path rules: leading `@` and Unicode spaces stay as written, `edit` falls back through pi's spelling candidates (as-written first, then the macOS spelling variants, then the plain-space forms — the first entry that exists wins, probed with `lstat` so a dangling symlink named as-written wins), and `write` keys the path as written.
- Windows: Git Bash/MSYS/WSL drive paths normalize to native form, `~\` expands, and the per-file "all" memory compares case-insensitively via pi's comparison key (used for identity only, never for display or filesystem access).
- Bump pi dev dependency to 1.11.0.

## [1.4.0]

- Aligned dev dependencies with pi 1.5.0.
- Report pi as blocked on user input while the Neovim approval prompt waits.
