# IDE Sync

VS Code extension (publisher FaberVi, **IDE Sync**, package/VSIX `ide-sync`, extension id `fabervi.cursor-sync`) that syncs the host it is running in. **Grok Build** (product name; `appName` may still contain `cursor`) syncs user settings and selected `~/.cursor` assets. Devin Desktop syncs its own User folder and selected agent files. **Antigravity IDE** (post-2.0 layout only: `Antigravity IDE\User`, `~/.gemini/config`, `~/.gemini`, `~/.agents`; never the legacy `Antigravity`/`.antigravity`/`~/.gemini/antigravity`) syncs its User folder and agent customization files. All three go to a private GitHub repository, each host on its own branch (`grok-build`, `devin`, `antigravity`). Gist destination was removed in 2.0.0. Visual Studio Code is not a supported host.

The local clone is `ExtensionContext.globalStorageUri/sync-repo`. On Windows that is `%APPDATA%\Cursor\User\globalStorage\fabervi.cursor-sync\sync-repo` when the host is Grok Build, and the Devin/Antigravity extension host equivalent when the host is Devin/Antigravity. Synced files sit under the canonical folder `ide-sync/` on every host branch. Legacy folders (`sync-data`, `cursor-sync`, `devin-sync`, `antigravity-sync`) are read once and promoted to `ide-sync/` on the next clone update. Grok Build keys are `ide-sync/grokbuild-user/` and `ide-sync/dot-grokbuild/`. Legacy clone keys `cursor-user/` and `dot-cursor/` are still read and rewritten on the next Push. Devin keys are `ide-sync/devin-ide/`, `ide-sync/devin-agent/`, `ide-sync/dot-devin/`, `ide-sync/codeium-legacy/`, and `ide-sync/dot-agents/` (the cross-vendor `~/.agents` folder). Antigravity keys are `ide-sync/antigravity-user/`, `ide-sync/dot-gemini/` (`~/.gemini/config`), `ide-sync/dot-gemini-root/` (`~/.gemini` root files only), and `ide-sync/dot-agents/` (reused `~/.agents`, on the antigravity branch/path). `manifest.json` records `host`; a manifest without `host` is blocked for every non-Grok host — except a hostless manifest over a placeholders-only folder whose file table is empty, which is healed by stamping the active host. Skill folders on disk for Grok Build are `~/.cursor/skills/<name>` (sync key `dot-grokbuild/skills/<name>`; leftover clones may still store `dot-cursor/skills/<name>` until the next Push). While the personal agent store holds a skill folder (the observable equivalent of Cursor's server-side "Sync Skills for Cloud Agents" toggle being on), the store's `files/skills` is the ONLY canonical skills source and `~/.cursor/skills` is a shadow that sync must never enumerate as entries, write, or delete (read only to detect divergence before a Push refusal; skill-artifact migration is the one excepted writer). A store holding only loose files stays canonical only when `~/.cursor/skills` holds no skill folder. A link-shaped or ambiguous personal store fails closed instead: enumeration is incomplete and Push refuses — there is no fallback to the shadow copy. Otherwise `~/.cursor/skills` is canonical. Devin skill folders include the agent `skills/<name>` directory and are never removed as a directory during replace. Antigravity skill folders are `~/.gemini/config/skills/<name>` and `~/.agents/skills/<name>`, with the same never-remove-the-directory rule.

User-facing copy says **Grok Build**. Do not rename extension ids, command ids (`cursorSync.*`, `openCursorFolder`), or on-disk paths (`Cursor/User`, `.cursor`) unless the IDE itself moves those folders. Git sync keys for this host are `grokbuild-user/` and `dot-grokbuild/`.

This extension writes real user files. Treat every sync change as potentially destructive.

## Commands

Use pnpm. Node 20+, Git on PATH, VS Code `^1.107.0` (floor set by Antigravity IDE 1.107; Grok Build/Devin are newer and still satisfy it). Do not raise the floor without checking every API used against `@types/vscode` at that floor.

```bash
pnpm install
pnpm run build
pnpm run lint
pnpm test
pnpm run package
```

`pnpm run lint` is `tsc --noEmit`. Tests are Vitest. The sidebar is a webview (`src/sidebar/`) with Sync and Settings. `refreshSidebar()` updates that webview only, not Grok Build's native Composer history. `tsc` never emits (`"noEmit": true` in tsconfig): `dist/` comes only from esbuild via `pnpm run build` / `pnpm run watch` / `pnpm run package` — a bare `tsc` invocation produces nothing.

`extension.ts` stays thin: register commands, wire modules, start background work. Put behavior in the module that already owns it.

## Editor diagnostics (tsconfig & JSON schema)

Pitfalls already hit once — do not reintroduce:

- `tsconfig.json` is a **single project covering `src/**` and `tests/**`** with `"types": ["node"]`, `"module": "ESNext"`, `"moduleResolution": "Bundler"` (so `import.meta` in tests and `.js`-extension imports both typecheck). Excluding `tests` from tsconfig makes the editor fall back to an inferred project without Node globals: TS2591 "Cannot find name 'Buffer' / 'node:buffer'" in test files **while `pnpm run lint` still passes**, because the CLI only checked `src`. CLI green does not mean editor clean — verify editor diagnostics (Problems / ReadLints), not just `tsc`.
- Do not split tsconfig per folder (`tsconfig.tests.json`): some editors ignore secondary tsconfigs and keep tests in the inferred project. One project, and `pnpm run lint` (`tsc --noEmit`) must keep covering tests.
- In tests, import Node value globals explicitly (`import { Buffer } from "node:buffer"`) instead of relying on ambient globals; this stays clean even if an editor misassigns the project.
- JSON schema hints (severity Hint) on `tsconfig.json` / `package.json` are editor settings, not code defects: "Unable to load schema from schemastore" means `json.schemaDownload.enable` is off in user settings. The workspace override lives in the tracked `.vscode/settings.json` (`"json.schemaDownload.enable": true`); workspace settings win over user settings.
- The manifest schema requires `icon` on every `contributes.views` entry (e.g. `"$(sync)"`, same codicon as the views container); omitting it yields a "Missing property icon" hint. `vsce` accepts and ignores/handles it fine.

## Repo workflow

- Do not commit or push unless the user asks. A requested commit-and-push pushes the current branch directly; this is the owner's own repo, so no pull request.
- Maintenance commits: update `CHANGELOG.md` and `package.json` together, in phased semver commits. If the version was not bumped for the change set, ask before releasing. Keep `pnpm-lock.yaml` aligned with `package.json`.
- Do not stage `docs/` unless the user asks. `docs/superpowers/specs/` and `docs/superpowers/plans/` are gitignored. Shipped docs live under `docs/`. `package-vsix.sh` is tracked.
- Paths must work on Windows, macOS, and Linux. On Windows the shell is PowerShell 5.x: do not chain commands with `&&`.

## Sync safety

Never silently drop user data. Keep rollback, conflict handling, checksums, and manifest compatibility. A change that overwrites local files follows the existing confirm path.

- Tokens stay in SecretStorage. Do not print, log, or put them in `settings.json` or telemetry.
- Push copies the machine into the clone, then deletes clone files that are not on disk. A skill directory that is **missing** is a real deletion and will be published. An **empty** skill directory is normally a vacant shell: `restoreVacantSkillFoldersFromClone` refills it from the clone before push or pull. Skip that refill only when sync state shows the prefix was synced before and the canonical folder is now empty or gone (offline deletion); then publish the deletion instead of refilling.
- A file directly in `skills/` (for example `operations.json`) is a file, not a skill folder.
- On replace, clear the skill folder's children and write the clone files back. Do not `rm` the skill directory itself. Record the skill-folder backup on the sync journal before clearing, so a failure midway can restore it. On Windows an open directory handle deletes the contents, then fails the rmdir, and the write-back never runs. A local-only skill whose empty directory cannot be removed stays in place and the pull continues.
- Windows lock recovery uses Restart Manager on files only (not the directory, not junctions), in batches. It may close the process that holds a file after checking the live image. Never kill Grok Build, VS Code, Devin, Windsurf, Antigravity IDE (`Antigravity IDE`, `antigravity-ide`, and its `agy` backend hub under `~/.gemini/bin`), this extension host, or Windows session processes (`svchost`, `csrss`, `lsass`, and the other critical images).

## Sync set

The allowlist is fixed in code. Do not read a saved `ideSync.enabledPaths`, `cursorSync.enabledPaths`, or `ideSync.devin.enabledPaths`. Grok Build publishes settings, keybindings, snippets, extensions, VSIX packages, hooks, `agents/**/*.md`, and skills. Devin publishes the same kinds of files under its scoped prefixes, including `agent:hooks.v1.json`, `agent:hooks/**`, `agent:config.json`, `agent:agents/**`, `dot:rules/**`, the user-written `codeium:windsurf/memories/global_rules.md` (Cascade `*.pb` memories stay local: they are machine- and project-bound encrypted blobs), and the `dotagents` scope (`~/.agents` skills and `.skill-lock.json`, clone prefix `dot-agents/`). Antigravity publishes `settings.json`, `keybindings.json`, `snippets/**`, `extensions.json`, `vsix/**` (`antigravity-user/`); `skills/**`, `rules/**`, `agents/**/*.md`, `hooks.json`, `config.json` with machine-local keys stripped (`plugins`, `userSettings/remoteControlHostname`), and gated `mcp_config.json` (`dot-gemini/`); `AGENTS.md`/`GEMINI.md` both in `~/.gemini/config` (`geminiconfig:AGENTS.md`, `geminiconfig:GEMINI.md` → `dot-gemini/`) and at the `~/.gemini` root (`dot-gemini-root/`); and the reused `dotagents` scope on its branch. `~/.gemini` projects, plugins, `.skills-repo-cache`, builtin, logs/history/tmp stay local. MCP files are added only when `mcp.syncEnabled` is on (default on): this gates the root MCP config copies (`mcp.json`, `mcp_config.json` at their scoped roots). An `mcp_config.json` inside a synced `skills/**` tree is skill content, not the user's MCP configuration, and follows the skill regardless of the toggle. An explicit user `false` still wins and must not delete a remote MCP file.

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

- Sync destination is a GitHub repository. The clone is `%APPDATA%\Cursor\User\globalStorage\fabervi.cursor-sync\sync-repo` on Windows, under the canonical folder `ide-sync` on every host branch. Legacy folders (`cursor-sync`, `sync-data`, `devin-sync`, `antigravity-sync`) are promoted on clone update. Gists are not a destination.
- Skill replace must not remove the skill directory. Push treats a missing skill directory as a deletion and an empty one as vacant, and refills the vacant one from the clone first.
- Conversations are not synced. The allowlist is fixed in code; MCP defaults on.
- User-facing IDE name is **Grok Build**; host kind in code remains `cursor` when `appName` contains `grok` or `cursor`.
- Antigravity IDE is the third host kind (`antigravity`, matched before the grok/cursor fallback): branch `antigravity`, default folder `ide-sync`, post-2.0 layout only. Telemetry has no network transport; a GA4 secret must never be hardcoded in the bundle again (server-side proxy or nothing).