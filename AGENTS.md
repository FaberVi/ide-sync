# IDE Sync

VS Code extension (publisher FaberVi, **IDE Sync**, package/VSIX `ide-sync`, extension id `fabervi.cursor-sync`) that syncs the host it is running in. **Grok Build** (product name; `appName` may still contain `cursor`) syncs user settings and selected `~/.cursor` assets. Devin Desktop syncs its own User folder and selected agent files. Both go to a private GitHub repository. Gist destination was removed in 2.0.0. Visual Studio Code is not a supported host.

The local clone is `ExtensionContext.globalStorageUri/sync-repo`. On Windows that is `%APPDATA%\Cursor\User\globalStorage\fabervi.cursor-sync\sync-repo` when the host is Grok Build, and the Devin extension host equivalent when the host is Devin. Synced files sit under `ideSync.destination.path` (Grok Build default `cursor-sync`, Devin default `devin-sync`; an existing `cursorSync.destination.path` user value still wins). Grok Build keys stay `{base}/cursor-user/` and `{base}/dot-cursor/`. Devin keys are `{base}/devin-ide/`, `{base}/devin-agent/`, `{base}/dot-devin/`, `{base}/codeium-legacy/`, and `{base}/dot-agents/` (the cross-vendor `~/.agents` folder). `manifest.json` records `host`. Skill folders on disk for Grok Build are `~/.cursor/skills/<name>` (sync key `dot-cursor/skills/<name>`). Devin skill folders include the agent `skills/<name>` directory and are never removed as a directory during replace.

User-facing copy says **Grok Build**; do not rename extension ids, command ids (`cursorSync.*`, `openCursorFolder`), sync keys (`cursor-user/`, `dot-cursor/`), or on-disk paths (`Cursor/User`, `.cursor`).

This extension writes real user files. Treat every sync change as potentially destructive.

## Commands

Use pnpm. Node 20+, Git on PATH, VS Code/Grok Build `^1.128.0`.

```bash
pnpm install
pnpm run build
pnpm run lint
pnpm test
pnpm run package
```

`pnpm run lint` is `tsc --noEmit`. Tests are Vitest. The sidebar is a webview (`src/sidebar/`) with Sync and Settings. `refreshSidebar()` updates that webview only, not Grok Build's native Composer history.

`extension.ts` stays thin: register commands, wire modules, start background work. Put behavior in the module that already owns it.

## Repo workflow

- Do not commit or push unless the user asks. A requested commit-and-push pushes the current branch directly; this is the owner's own repo, so no pull request.
- Maintenance commits: update `CHANGELOG.md` and `package.json` together, in phased semver commits. If the version was not bumped for the change set, ask before releasing. Keep `pnpm-lock.yaml` aligned with `package.json`.
- Do not stage `docs/` unless the user asks. `docs/superpowers/specs/` and `docs/superpowers/plans/` are gitignored. Shipped docs live under `docs/`. `package-vsix.sh` is tracked.
- Paths must work on Windows, macOS, and Linux. On Windows the shell is PowerShell 5.x: do not chain commands with `&&`.

## Sync safety

Never silently drop user data. Keep rollback, conflict handling, checksums, and manifest compatibility. A change that overwrites local files follows the existing confirm path.

- Tokens stay in SecretStorage. Do not print, log, or put them in `settings.json` or telemetry.
- Push copies the machine into the clone, then deletes clone files that are not on disk. A skill directory that is **missing** is a real deletion and will be published. An **empty** skill directory is a vacant shell: `restoreVacantSkillFoldersFromClone` refills it from the clone before push or pull. Do not skip that restore.
- A file directly in `skills/` (for example `operations.json`) is a file, not a skill folder.
- On replace, clear the skill folder's children and write the clone files back. Do not `rm` the skill directory itself. Record the skill-folder backup on the sync journal before clearing, so a failure midway can restore it. On Windows an open directory handle deletes the contents, then fails the rmdir, and the write-back never runs. A local-only skill whose empty directory cannot be removed stays in place and the pull continues.
- Windows lock recovery uses Restart Manager on files only (not the directory, not junctions), in batches. It may close the process that holds a file after checking the live image. Never kill Grok Build, VS Code, Devin, Windsurf, this extension host, or Windows session processes (`svchost`, `csrss`, `lsass`, and the other critical images).

## Sync set

The allowlist is fixed in code. Do not read a saved `ideSync.enabledPaths`, `cursorSync.enabledPaths`, or `ideSync.devin.enabledPaths`. Grok Build publishes settings, keybindings, snippets, extensions, VSIX packages, hooks, `agents/**/*.md`, and skills. Devin publishes the same kinds of files under its scoped prefixes, including `agent:hooks.v1.json`, `agent:hooks/**`, `agent:config.json`, `agent:agents/**`, `dot:rules/**`, the user-written `codeium:windsurf/memories/global_rules.md` (Cascade `*.pb` memories stay local: they are machine- and project-bound encrypted blobs), and the `dotagents` scope (`~/.agents` skills and `.skill-lock.json`, clone prefix `dot-agents/`). MCP files are added only when `mcp.syncEnabled` is on (default on). An explicit user `false` still wins and must not delete a remote MCP file.

Conversations are not synced. Push deletes leftover root files `cursor-chat.json` and `chat-bundles.json`. On activate, strip checksum keys `dot-cursor/cursor-chat.json` and `dot-cursor/chat-bundles.json` from sync state without logging them. Do not delete a skill directory that happens to be named for an old chat workflow if it is already installed.

## Before finishing

Build, lint, and the tests that cover the change. Update `CHANGELOG.md` when behavior changes. Do not commit secrets, weaken confirmations, or reformat unrelated code.

## Learned User Preferences

- Do not commit or push without an explicit ask. A requested commit-and-push pushes the current branch directly (own repo, no pull request).
- Package maintenance uses phased semver commits, `CHANGELOG.md`, and `package.json`. Ask before releasing when the version was not bumped.
- Do not stage `docs/` unless asked. `docs/superpowers/` is gitignored.
- Use pnpm for package operations.
- Refresh this file via continual-learning only when asked.

## Learned Workspace Facts

- Sync destination is a GitHub repository. The clone is `%APPDATA%\Cursor\User\globalStorage\fabervi.cursor-sync\sync-repo` on Windows, under `cursorSync.destination.path` (default `cursor-sync`). Gists are not a destination.
- Skill replace must not remove the skill directory. Push treats a missing skill directory as a deletion and an empty one as vacant, and refills the vacant one from the clone first.
- Conversations are not synced. The allowlist is fixed in code; MCP defaults on.
- User-facing IDE name is **Grok Build**; host kind in code remains `cursor` when `appName` contains `grok` or `cursor`.