# IDE Sync

Community fork of [**Cursor Sync**](https://github.com/Marcelo-Barella/cursor-sync) by [Marcelo Barella](https://github.com/Marcelo-Barella). Maintained by **Vincenzo Fabiano** ([FaberVi/ide-sync](https://github.com/FaberVi/ide-sync)). The marketplace name is **IDE Sync**; the extension id stays `fabervi.cursor-sync`.

Sync the IDE you are running. **Cursor** syncs user settings and selected `~/.cursor` assets. **Devin Desktop** syncs its User folder and the agent files listed in `ideSync.devin.enabledPaths`. Both use a **private GitHub repository** and a local `git` clone, with manual push/pull and optional scheduled sync. Cursor also has a **Chats** sidebar. Devin leaves chat databases on the machine.

**Highlights (3.0):** public name **IDE Sync**; Devin Desktop host with `ideSync.devin.enabledPaths`; `ideSync.*` settings with `cursorSync.*` aliases; bulk-folder warning before sync; Cursor chat sync unchanged.

**Highlights (2.2.x):** sync review panel, local deletion replay, Windows lock recovery, live files tracked count, Italian UI.

Current version: **3.0.0**. Development happens on the **`dev`** branch; **`main`** tracks stable releases. Requires **Cursor or Devin Desktop 1.128+** (`engines.vscode`), **Git on PATH** (Git for Windows on Windows), and a GitHub PAT with **`repo`** scope (or fine-grained Contents access to the target repository). Visual Studio Code is not a supported host.

## Upstream

| | |
|---|---|
| Original project | [Marcelo-Barella/cursor-sync](https://github.com/Marcelo-Barella/cursor-sync) |
| Original author | Marcelo Barella |
| This fork | [FaberVi/ide-sync](https://github.com/FaberVi/ide-sync) |
| Maintainer | Vincenzo Fabiano |

## Build and Install

### Prerequisites

- [Node.js](https://nodejs.org/) 20+ and [pnpm](https://pnpm.io/)
- [Git](https://git-scm.com/download/win) on PATH (Git for Windows on Windows)
- [Cursor](https://cursor.com/) with the `cursor` CLI on your `PATH`, or Devin Desktop (Install from VSIX)
- **Python 3** for chat disk import (auto-detected: `py -3` on Windows, `python3` elsewhere). Optional override: user-global `cursorSync.chatImport.pythonPath` in Cursor Settings

### 1. Install dependencies

```bash
git clone https://github.com/FaberVi/ide-sync.git
cd ide-sync
pnpm install
```

Upstream repository: `git clone https://github.com/Marcelo-Barella/cursor-sync.git`

### 2. Build the VSIX package

```bash
npm run package
```

This runs the production build (`esbuild`) and packages with `@vscode/vsce`. Output:

```
cursor-sync-<version>.vsix
```

For example: `cursor-sync-3.0.0.vsix` in the repository root.

On macOS or Linux you can also run `./package-vsix.sh`.

### 3. Install the extension

**Cursor**:

```bash
cursor --install-extension ./cursor-sync-3.0.0.vsix --force
```

Replace `3.0.0` with the version from `package.json`. Use `--force` to upgrade an existing install. Install the same VSIX from **Devin Desktop** (Extensions: Install from VSIX). Plain VS Code is not a supported host.

**Windows (PowerShell)**:

```powershell
cursor --install-extension "C:\path\to\ide-sync\cursor-sync-3.0.0.vsix" --force
```

### 4. Reload the window

Run **Developer: Reload Window** from the Command Palette so Cursor loads the new build.

### Development workflow

| Command | Description |
|---------|-------------|
| `pnpm run build` | Compile `dist/extension.js` only |
| `pnpm run watch` | Rebuild on file changes |
| `pnpm run package` | Build + create `.vsix` |
| `pnpm run lint` | TypeScript check (`tsc --noEmit`) |
| `pnpm test` | Run Vitest |

For day-to-day development, open this folder in Cursor and press **F5** (Extension Development Host) instead of packaging a VSIX each time.

## What Is Synced

### Cursor User Config

| Platform | Path |
|----------|------|
| Windows  | `%APPDATA%\Cursor\User\` |
| macOS    | `~/Library/Application Support/Cursor/User/` |
| Linux    | `~/.config/Cursor/User/` |

Default `cursorSync.enabledPaths` includes `settings.json`, `keybindings.json`, `snippets/**`, `extensions.json`, `vsix/**`, `skills/**`, `commands/**/*.md`, `rules/*.mdc`, `agents/*.md`, `cli-config.json`, `hooks.json`, and `tasks.json`. Each glob is matched under **both** Cursor User and `~/.cursor`.

### Cursor user data (`~/.cursor`)

Skill-creator / skill-forge eval artifacts (`skill-snapshot/`, `skill-*-backup/`, and `iteration-*` / `eval-*` / `outputs` under eval workspaces) are **never** synced. On activate and after push/pull/import, IDE Sync can merge missing files from snapshots into live skills, relocate orphan snapshots, and publish recovered skills without a full settings push.

### Optional MCP servers

When `cursorSync.mcp.syncEnabled` is true, Push/Pull also include `mcp.json`. That file can contain MCP server URLs, tokens, and headers — keep the destination private. The toggle overrides a glob in `enabledPaths`. Turning it off does not delete a remote `mcp.json`.

### Always excluded

Extension caches, logs, databases, cookies, `node_modules`, `.git`, and other denylisted paths are skipped. Skill-creator artifact folders under `.cursor/skills/` are excluded. Files above `cursorSync.maxFileSizeKB` (default 512 KB) are skipped. `cursorSync.excludeJsonKeys` (default `python.defaultInterpreterPath`) omits those top-level keys from synced JSON object files; use `excludeGlobs` for whole files.

### Optional chat collection

When `cursorSync.chats.syncEnabled` is true (**default off**), Push/Pull/Sync Now also sync a single `cursor-chat.json` collection at the repository base path (native chat JSON payloads, optionally encrypted). Chat files stay under `~/.cursor/` (not in the Git project tree). Each chat is identified by the project folder (`~/path/to/repo`) plus conversation id, so the same id in two workspaces is kept as two chats. Pull restores into that project's `~/.cursor/chats/<md5(folder)>/` when the folder exists on this machine (otherwise you pick a folder). Composer activation (`composer.createNew`) runs only for chats that belong to the currently open workspace. The collection is packed newest-first and capped at `cursorSync.chats.maxCollectionSizeKB` (default 8192); skipped chats are listed by title and project in the Sync tab history and Output log.

## Setup

### 1. Create a GitHub Personal Access Token

Use a [classic PAT](https://github.com/settings/tokens) with **`repo`** scope, or a [fine-grained token](https://github.com/settings/personal-access-tokens/new) with Contents: Read and write on the target repository.

### 2. Configure the extension

1. Command Palette → **IDE Sync: Configure GitHub**.
2. Paste your token (stored in VS Code SecretStorage). The PAT is passed to git only as `http.extraHeader`; it is never written into the remote URL or `.git/config`.
3. Enter `owner/name`. If the repository does not exist you can create it (private or public).

The local clone lives under extension global storage (`sync-repo`), sparse-checked out to `ideSync.destination.path`. Cursor defaults to `cursor-sync` (`{path}/cursor-user/…`, `{path}/dot-cursor/…`, optional `{path}/cursor-chat.json`). Devin defaults to `devin-sync` when path is unset (`devin-ide/`, `devin-agent/`, `dot-devin/`, `codeium-legacy/`). Legacy `cursorSync.*` keys still work as aliases.

### 3. Push and pull

- **Push Now** copies Cursor User + `~/.cursor` into the clone and `git push` (no force; Git refuses non-fast-forward). If origin is ahead, Push refuses until you Pull. If histories have diverged, Push refuses until **Reset to remote** or you fix the clone in a file manager.
- **Pull Now** fast-forwards the clone, then **mirrors** synced Cursor folders from it (deletes local-only synced files and replaces skill folders). Files you already synced and then removed on this machine stay deleted and are listed in the review tab; the next push removes them from the repository. A modal names incoming commits and the local-only files that will be deleted.
- **Reset to remote** discards local clone commits, matches origin, then copies into Cursor (same mirror confirmation).
- **Open clone** reveals the clone directory in the OS file manager.
- **Sync Now** uses the same decision table as the scheduler: pull if origin is ahead or a never-synced machine already has nested clone files; otherwise push. If origin is ahead and this machine deleted synced files, those deletions are committed in the local clone and replayed onto origin before remote files are copied in, then pushed. A Sync Now pull is git-like: it updates tracked files and **keeps local-only** synced files (skills, rules, MCP, settings, extras in a tracked skill). Files removed on this machine after a previous sync stay deleted (listed in the review tab when origin is ahead). If both sides changed the same file, an **editor tab** (`IDE Sync: Conflicts`) lets you keep local or remote per file. Fast-forward only — no content merge, except replaying a local deletion commit when origin is also ahead. **Reset to remote** still mirrors the clone, including files you deleted locally.
- When origin is ahead, the Sync tab shows a banner, the status bar shows remote updates, and a toast appears once until you pull or histories match again.
- Scheduled sync **never** shows the pull replace modal or the conflict tab: if a pull would be required it skips and records history `"pull required"`.
- **Stop Sync** aborts the in-flight run, restores local Cursor files that run changed, and can `git reset --hard` the clone to the SHA captured before copy.

Gist destination, one-shot Gist export/import, and the old Gist Mirror destination were removed in 2.0. Leftover `destination.type = gist` settings show a warning to connect a repository; there is no automatic Gist content migration.

Configure destination in the sidebar **Settings** tab or via `ideSync.destination.repo` / `branch` / `path`.

## Commands

| Command | Description |
|---------|-------------|
| `IDE Sync: Sync Now` | Fast-forward like git (keep local-only files; conflict tab if needed), then push when origin is not ahead |
| `IDE Sync: Stop Sync` | Abort in-flight push/pull/sync and undo local files from this run |
| `IDE Sync: Configure GitHub` | Set or update PAT and repository |
| `IDE Sync: Push Now` / `Pull Now` | Copy Cursor → clone → origin, or origin → clone → Cursor |
| `IDE Sync: Reset to Remote` | Discard local clone commits and replace synced Cursor files from origin |
| `IDE Sync: Open Sync Clone` | Reveal the local git clone in the file manager |
| `IDE Sync: Show Status` | Show last sync metadata |
| `IDE Sync: Reset Extension State` | Clear token, sync state, local clone, and reset core settings |
| `IDE Sync: Save Chat Locally` / `Load Chat from Local Bundle` | Local `cursor-chat.json` (legacy `chat-persistence` still imports) |
| `IDE Sync: Export Chat Bundle` / `Import Chat Bundle` | Workspace chat I/O (`cursor-chat.json`) |
| `IDE Sync: Export Current Chat Bundle` | From open Composer tab |
| `IDE Sync: Import Chat Bundle (Activate)` | Import with Phase B activation |
| `IDE Sync: Verify Chat Import` | Post-import disk/activation checks |
| `IDE Sync: Validate Chat Backups` | Inspect local backup tier coverage |
| `IDE Sync: Set Chat Encryption Password` | Password for encrypted `cursor-chat.json` in the clone |

Sync failures (push, pull, Sync Now, scheduled) offer **Debug with Cursor** when available: a sanitized debug prompt with optional Composer prefill.

> **Transport-chat scripts** ship inside the extension (`resources/transport-chat/scripts/`). Chat import uses bundled `cursor_chat_io.py` via the extension — no separate `~/.cursor/skills/transport-chat` install is required (legacy skill workflow removed in v0.7.0).

## Sidebar

The **IDE Sync** activity bar view has three tabs:

### Sync

- Status card (relative last sync, direction, **files tracked** from the live file scan after hydration — not a stale checksum count from an old sync). On first open the tab shows **Loading…** until sync metadata is hydrated — not a false “never synced” state.
- View title: **refresh sync status** only (localized in Italian when `cursorSync.ui.language` is `it`).
- **Sync Now**, then Push, Pull, and Reset to remote. Open clone and Cursor folder sit in a separate Folders row; they only reveal a directory
- Sync history: click a row to open its file list in the file panel (the same one used for commit and status files). Click a file there to open it in the editor. Delete one entry (trash icon) or **Clear** all via the control next to the History title (both ask for modal confirmation)
- Live progress with elapsed time and absolute percent on pull/push; large repo pushes upload Git trees in chunks to avoid GitHub timeouts

### Chats

- **Local chats by project** — conversations under `~/.cursor/projects/<project>/agent-transcripts/<uuid>/`, grouped by project with collapsible headers, pagination, backup tier badges (full / resume / partial / archive), **Open**, and **Files**
- **Imports & bundles** — import history, re-activate, reveal transcripts
- **Active operation** — Phase A (disk) / Phase B (activation) progress during import

Use this tab for chat transport across machines or repos (not the deprecated standalone transport-chat skill).

### Settings

Editable controls for schedule, repository (`owner/name`, branch, path), Devin path globs, chat import defaults (Cursor), MCP sync, and UI language (English / Italian). `ideSync.chatImport.pythonPath` is shown read-only — set it in user Settings for security.

## Settings (highlights)

Prefer `ideSync.*`; each key has a hidden `cursorSync.*` alias with the same behavior.

| Setting | Default | Description |
|---------|---------|-------------|
| `ideSync.destination.repo` | `""` | GitHub repository as `owner/name` |
| `ideSync.destination.branch` | `main` | Branch used for the clone |
| `ideSync.destination.path` | `cursor-sync` | Folder inside the repo (Devin uses `devin-sync` when unset) |
| `ideSync.devin.enabledPaths` | (see `package.json`) | Devin scopes as `scope:glob` |
| `ideSync.schedule.enabled` | `true` | Periodic pull/push decision (pulls are skipped until confirmed) |
| `ideSync.schedule.interval` | `30` | With `intervalUnit` (`seconds` or `minutes`) |
| `ideSync.ui.language` | `en` | Sidebar UI: `en` or `it` |
| `ideSync.chats.syncEnabled` | `false` | Include chat collection in sync (Cursor only) |
| `ideSync.chats.encrypt` | `true` | Encrypt `cursor-chat.json` in the clone (Argon2id + AES-GCM) |
| `ideSync.mcp.syncEnabled` | `false` | Include `mcp.json` (may contain secrets) |
| `ideSync.chats.pullUpdatePolicy` | `newerWins` | How pull handles existing local chats when updates enabled |
| `ideSync.chatImport.activateDefault` | `false` | Offer activation after import |
| `ideSync.chatImport.useProtobufHydration` | `true` | TS protobuf hydration for native import |
| `ideSync.chatImport.pythonPath` | `""` | User-global Python path (workspace values ignored) |
| `ideSync.syncExtensions.autoInstall` | `true` | Prompt to install missing extensions on pull (never silent) |

See `package.json` `contributes.configuration` for the full list.

## Chat export and import

Chat bundles use `type: chat-persistence` with `schemaVersion` 1 or 2:

- Transcript JSONL under `~/.cursor/projects/.../agent-transcripts/`
- Optional `store.db` under `~/.cursor/chats/<md5(workspace)>/<conversationId>/`
- Sidebar snapshots and optional Layer 4 `diskKvSnapshot` (global `state.vscdb` rows) for tool/MCP fidelity

**Local**: Save/Load commands store bundles under extension global storage.

**Repository sync**: When `chats.syncEnabled` is on, Push writes `cursor-chat.json` at the repo base path (native `version: 1` document or `type: "cursor-chat-collection"`). Encrypted envelopes use kinds `cursor-chat` / `cursor-chat-collection`. Pull reads that clone file. Chat import does **not** prompt for Reload Window.

**From Composer**: Use editor title actions or **Export Current Chat Bundle** when `resourceScheme == cursor.composer`.

Details: [`docs/chat-import-activate.md`](docs/chat-import-activate.md).

## Agent transcripts

Local transcript discovery still backs chat bundles (`agent-transcripts/**/*.jsonl` and related store paths). One-shot Gist transcript export/import was removed in 2.0.

Fidelity notes: [`docs/transcript-fidelity-matrix.md`](docs/transcript-fidelity-matrix.md).

## Extension list sync

Push writes `extensions.json` (non-builtin extensions). Status checks and Sync Now rebuild that file from `~/.cursor/extensions` first, so an update is visible even when this window still has the previous version loaded. Each entry records whether it came from the store (`source: gallery`) or from a local package (`source: vsix`). Store extensions stay an id and version and are reinstalled from the marketplace. Local packages are copied into `vsix/` (up to 50 MB) and reinstalled from that file, so an extension you built yourself still arrives on the other machine. **`syncExtensions.autoInstall` defaults on**: Pull and Sync Now prompt **Install / Skip** for missing extensions (never silent). Turn it off for zero prompts. When `syncExtensions.autoUninstall` is on, extras not in the synced list are uninstalled without a second prompt.

## Security

- PAT stored only in VS Code SecretStorage and passed to git as `http.extraHeader`.
- Sync targets the GitHub repository you configure. Prefer a **private** repo if you enable MCP or chat sync.
- `cursorSync.chatImport.pythonPath` and `transportChatScriptDir` honor **user-global** values only (workspace overrides are ignored).
- Optional client-side encryption for the cloned chat collection (`cursorSync.setChatEncryptionPassword`).
- Anonymous usage metrics may be sent without tokens, paths, or repository ids (see extension analytics implementation).

## Diverged clone

Push and Sync Now refuse when the local clone and origin have diverged (fast-forward only; no force-push). Use **Reset to remote** to discard local clone commits and replace Cursor files from origin, or **Open clone** and fix the git history yourself.

## Recovery

Failed pull/import rolls back partial file writes from automatic backups (last three snapshots retained).

## Reset

**Reset Extension State** clears the token, remote linkage, local git clone, cached extension list, and resets core sync settings to defaults (extension auto-install/uninstall settings are preserved).

## License

MIT — see upstream [Marcelo-Barella/cursor-sync](https://github.com/Marcelo-Barella/cursor-sync).
