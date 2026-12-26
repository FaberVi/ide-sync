# IDE Sync

**IDE Sync** syncs IDE settings, installed extensions, hooks, MCP, subagents, and installed skills across machines for **Grok Build**, **Devin Desktop**, and **Antigravity IDE**, using a private GitHub repository. Repository: [FaberVi/ide-sync](https://github.com/FaberVi/ide-sync). Maintained by **Vincenzo Fabiano**. The marketplace name is **IDE Sync**; the packaged VSIX is `ide-sync-<version>.vsix`. The extension id stays `fabervi.cursor-sync`.

Sync the IDE you are running. **Grok Build** syncs user settings and the matching files under `~/.cursor`. **Devin Desktop** syncs the same kinds of files from its User folder and agent directories. **Antigravity IDE** syncs its User folder plus the agent customization files under `~/.gemini/config` and the cross-vendor `~/.agents` skills. All three use a **private GitHub repository** and a local `git` clone, with manual push/pull and optional scheduled sync, each on its own branch. Conversations are not synced.

## Supported hosts (3.2)

| Host | Git branch | Repo folder | What syncs |
|------|------------|-------------|------------|
| **Grok Build** | `grok-build` | `ide-sync` | `Cursor/User` (settings, keybindings, snippets, extensions, VSIX, hooks, agents, skills) and the matching files under `~/.cursor` |
| **Devin Desktop** | `devin` | `ide-sync` | Devin User folder, agent config/hooks/skills, `~/.devin` rules, Windsurf-legacy user files, and `~/.agents` |
| **Antigravity IDE** | `antigravity` | `ide-sync` | `Antigravity IDE/User`, `~/.gemini/config`, root `AGENTS.md`/`GEMINI.md` under `~/.gemini`, and `~/.agents` (post-2.0 layout only) |

Each host writes only its own branch; the folder is `ide-sync/` on every branch. Legacy folders (`sync-data`, `cursor-sync`, `devin-sync`, `antigravity-sync`) are still read once from an existing clone and promoted to `ide-sync/` on the next clone update. A repository manifest from another host is refused instead of mixing trees, and so is a manifest with no `host` over real sync content (such a folder is a Grok Build backup); a hostless manifest over a placeholders-only folder whose manifest lists no files is healed by stamping the active host (one that still attests files stays blocked even on a placeholder folder). Visual Studio Code is not a supported host.

**Highlights (3.2):** Antigravity IDE host (branch `antigravity`, folder `ide-sync`); sync-safety fixes (a kept-local skill is never wiped by a mirror pull, cancelled pulls leave no refilled skill folders behind, and sync state never advances past files that were skipped); telemetry no longer leaves the machine.

**Highlights (3.0):** public name **IDE Sync**; Devin Desktop host; `ideSync.*` settings with `cursorSync.*` aliases; bulk-folder warning before sync; fixed sync set (no chat backup).

**Highlights (2.2.x):** sync review panel, local deletion replay, Windows lock recovery, live files tracked count, Italian UI.

Current version: **3.3.0**. Development happens on the **`dev`** branch; **`main`** tracks stable releases. Requires **Grok Build, Devin Desktop, or Antigravity IDE** (`engines.vscode` floor is VS Code 1.107, which Antigravity IDE 1.107 satisfies; Grok Build and Devin are newer), **Git on PATH** (Git for Windows on Windows), and a GitHub PAT with **`repo`** scope (or fine-grained Contents access to the target repository).

## Build and Install

### Prerequisites

- [Node.js](https://nodejs.org/) 20+ and [pnpm](https://pnpm.io/)
- [Git](https://git-scm.com/download/win) on PATH (Git for Windows on Windows)
- One supported host: **Grok Build** (the `cursor` CLI name is unchanged), **Devin Desktop**, or **Antigravity IDE**

### 1. Install dependencies

```bash
git clone https://github.com/FaberVi/ide-sync.git
cd ide-sync
pnpm install
```

### 2. Build the VSIX package

```bash
pnpm run package
```

This runs the production build (`esbuild`) and packages with `@vscode/vsce`. Output:

```
ide-sync-<version>.vsix
```

For example: `ide-sync-3.3.0.vsix` in the repository root.

On macOS or Linux you can also run `./package-vsix.sh`.

### 3. Install the extension

Install the same `ide-sync-3.3.0.vsix` on every host.

**Grok Build**:

```bash
cursor --install-extension ./ide-sync-3.3.0.vsix --force
```

Replace `3.3.0` with the version from `package.json` if it differs. Use `--force` to upgrade an existing install.

**Windows (PowerShell)**:

```powershell
cursor --install-extension "C:\path\to\ide-sync\ide-sync-3.3.0.vsix" --force
```

**Devin Desktop** and **Antigravity IDE**: Command Palette → **Extensions: Install from VSIX…** and pick that file.

Antigravity IDE's extension gallery is Open VSX. Do **not** install `fabervi.cursor-sync` from the Antigravity Extensions view unless Open VSX serves the current `package.json` version: earlier Open VSX builds declared `engines.vscode` `^1.128.0`, which Antigravity IDE 1.107 rejects. The VSIX built from the current version is the supported install path.

Plain VS Code is not a supported host.

### 4. Reload the window

Run **Developer: Reload Window** from the Command Palette in the host you installed into.

### Development workflow

| Command | Description |
|---------|-------------|
| `pnpm run build` | Compile `dist/extension.js` only |
| `pnpm run watch` | Rebuild on file changes |
| `pnpm run package` | Build + create `.vsix` |
| `pnpm run lint` | TypeScript check (`tsc --noEmit`) |
| `pnpm test` | Run Vitest |

For day-to-day development, open this folder in Grok Build and press **F5** (Extension Development Host) instead of packaging a VSIX each time.

## What Is Synced

### Grok Build User config (on disk: `Cursor/User`)

| Platform | Path |
|----------|------|
| Windows  | `%APPDATA%\Cursor\User\` |
| macOS    | `~/Library/Application Support/Cursor/User/` |
| Linux    | `$XDG_CONFIG_HOME/Cursor/User/` (honors `XDG_CONFIG_HOME`, otherwise `~/.config/Cursor/User/`) |

The sync set is fixed: `settings.json`, `keybindings.json`, `snippets/**`, `extensions.json`, `vsix/**`, `hooks.json`, `hooks/**`, `agents/**/*.md`, and `skills/**`. Each glob is matched under **both** Grok Build User and `~/.cursor` — with one exception: while a mounted personal agent store holds skill folders (the observable state behind Cursor's server-side **Sync Skills for Cloud Agents** toggle), `skills/**` is read from and written to the agent store only — `%LOCALAPPDATA%\Cursor\AgentStores\cursor_agent_stores\<store-id>\files\skills` on Windows, `~/Library/Application Support/Cursor/AgentStores/cursor_agent_stores/<store-id>/files/skills` on macOS, `${XDG_STATE_HOME:-~/.local/state}/cursor/agent-stores/cursor_agent_stores/<store-id>/files/skills` on Linux — and the `~/.cursor/skills` copy is a shadow sync never enumerates or writes (it is read only to detect divergence, and skill-artifact migration excepted); a store holding only loose files (no skill folder) is canonical only when `~/.cursor/skills` holds no skill folder either; a link-shaped or ambiguous store fails closed instead of falling back; otherwise `~/.cursor/skills` is the skills source. Rules, commands, tasks, and `cli-config.json` stay on the machine and are not published. A previously saved path list is ignored.

### Grok Build user data (`~/.cursor`)

Skill-creator / skill-forge eval artifacts (`skill-snapshot/`, `skill-*-backup/`, and `iteration-*` / `eval-*` / `outputs` under eval workspaces) are **never** synced. On activate and after push/pull, IDE Sync can merge missing files from snapshots into live skills, relocate orphan snapshots, and publish recovered skills without a full settings push.

### Devin Desktop

| What | On disk |
|------|---------|
| User config | `%APPDATA%\Devin\User\` (Windows), `~/Library/Application Support/Devin/User/` (macOS), `$XDG_CONFIG_HOME/Devin/User/` (Linux, honors `XDG_CONFIG_HOME`, otherwise `~/.config/Devin/User/`) |
| Agent config | `%APPDATA%\devin\` (Windows), `~/.config/devin/` (macOS), `$XDG_CONFIG_HOME/devin/` or `~/.config/devin/` on Linux (whichever exists on disk; honors `XDG_CONFIG_HOME` when Devin created that directory) |
| User data | `~/.devin/` |
| Windsurf legacy | `~/.codeium/windsurf/` |
| Cross-vendor skills | `~/.agents/` |
| Extensions manifest | `~/.devin/extensions/extensions.json` (read only, to pack private VSIX packages like the other hosts) |

The Devin sync set is fixed: `settings.json`, `keybindings.json`, `snippets/**`, `extensions.json`, and `vsix/**` from the User folder (clone prefix `devin-ide/`); `skills/**`, `agents/**`, `hooks.v1.json`, `hooks/**`, and `config.json` from the agent folder (prefix `devin-agent/`); `rules/**` from `~/.devin` (prefix `dot-devin/`); Windsurf-legacy `skills/**`, `rules/**`, `global_workflows/**`, and the user-written `memories/global_rules.md` (prefix `codeium-legacy/`); and `skills/**` plus `.skill-lock.json` from `~/.agents` (prefix `dot-agents/`). MCP-gated files are `mcp_config.json` in the agent folder and both `mcp_config.json` and `windsurf/mcp_config.json` under `~/.codeium`. Inside the agent `config.json`, the machine-local `shell` section is excluded from the synced copy. Cascade `*.pb` memories stay local (machine- and project-bound encrypted blobs). `~/.devin/plans` and `~/.devin/skills` are not published: plans are ephemeral, and Devin reads global skills from the agent folder and `~/.agents`, not from `~/.devin/skills`.

### Antigravity IDE

| What | On disk |
|------|---------|
| User config | `%APPDATA%\Antigravity IDE\User\` (Windows), `~/Library/Application Support/Antigravity IDE/User/` (macOS), `~/.config/Antigravity IDE/User/` (Linux, honors `XDG_CONFIG_HOME`) |
| Agent config | `~/.gemini/config/` |
| Extensions manifest | `~/.antigravity-ide/extensions/extensions.json` (read only, to pack private VSIX packages like the other hosts) |

The Antigravity sync set is fixed too: `settings.json`, `keybindings.json`, `snippets/**`, `extensions.json`, and `vsix/**` from the User folder (clone prefix `antigravity-user/`); `skills/**`, `rules/**`, `agents/**/*.md`, `hooks.json`, `config.json`, and `mcp_config.json` (MCP-gated) from `~/.gemini/config` (prefix `dot-gemini/`); `AGENTS.md` and `GEMINI.md` also sync from inside `~/.gemini/config` (same `dot-gemini/` prefix) as well as from `~/.gemini` itself (prefix `dot-gemini-root/`); and `skills/**` plus `.skill-lock.json` from the cross-vendor `~/.agents` (prefix `dot-agents/`, reused on the Antigravity branch). Inside `config.json`, the machine-local `plugins` section and `userSettings.remoteControlHostname` are excluded from the synced copy and each machine keeps its own. Everything machine-bound stays local: `projects/`, `plugins/`, `.skills-repo-cache`, `builtin`, logs, history, `globalStorage`/`workspaceStorage`, and the `.migrated` marker. Only the post-2.0 Antigravity IDE layout is supported (no legacy `Antigravity` / `.antigravity` folders).

### MCP servers

`ideSync.mcp.syncEnabled` defaults to **on**. Push/Pull then include `mcp.json` on Grok Build, `mcp_config.json` on Devin (both the agent config and the Windsurf legacy copies under `~/.codeium`), and `~/.gemini/config/mcp_config.json` on Antigravity IDE. Those files can contain MCP server URLs, tokens, and headers — keep the destination private. Turning the toggle off does not delete a remote MCP file.

### Always excluded

Extension caches, logs, databases, cookies, `node_modules`, `.git`, and other denylisted paths are skipped. Skill-creator artifact folders under `.cursor/skills/` are excluded. Files above `cursorSync.maxFileSizeKB` (default 512 KB) are skipped. `cursorSync.excludeJsonKeys` (default `python.defaultInterpreterPath`) omits those top-level keys from synced JSON object files; use `excludeGlobs` for whole files. Conversations are not part of the sync set. A later push removes leftover `cursor-chat.json` and `chat-bundles.json` from the clone and leaves the copies on disk alone.

## Setup

### 1. Create a GitHub Personal Access Token

Use a [classic PAT](https://github.com/settings/tokens) with **`repo`** scope, or a [fine-grained token](https://github.com/settings/personal-access-tokens/new) with Contents: Read and write on the target repository.

### 2. Configure the extension

1. Command Palette → **IDE Sync: Configure GitHub**.
2. Paste your token (stored in VS Code SecretStorage). The PAT is passed to git only as `http.extraHeader`; it is never written into the remote URL or `.git/config`.
3. Choose the repository from the list. **Create repository** still asks for `owner/name` and can create it (private or public).

The local clone lives under extension global storage (`sync-repo`), sparse-checked out to the canonical `ide-sync/` folder on every host branch (`ideSync.destination.path` always resolves to `ide-sync`; a saved per-host value such as `devin-sync` is only read once as a legacy folder to promote). Grok Build keys live under `ide-sync/grokbuild-user/…` and `ide-sync/dot-grokbuild/…` (legacy `cursor-user/` and `dot-cursor/` keys are still read and rewritten on the next Push). Devin keys are `ide-sync/devin-ide/`, `ide-sync/devin-agent/`, `ide-sync/dot-devin/`, `ide-sync/codeium-legacy/`, `ide-sync/dot-agents/`. Antigravity IDE keys are `ide-sync/antigravity-user/`, `ide-sync/dot-gemini/`, `ide-sync/dot-gemini-root/`, `ide-sync/dot-agents/`. Legacy `cursorSync.*` keys still work as aliases. The synced `vsix/` folder is managed for vsix-installed extension ids: when a new version is packed, superseded versions of the same id are pruned and the push mirror removes them, so do not keep manual copies named `<extension-id>-<version>.vsix` there.

### 3. Push and pull

- **Push Now** copies the active host's folders into the clone and `git push` (no force; Git refuses non-fast-forward). Grok Build: User + `~/.cursor`; Devin Desktop: its User and agent folders; Antigravity IDE: its User and `~/.gemini` agent folders. If origin is ahead, Push refuses until you Pull. If histories have diverged, Push refuses until **Reset to remote** or you fix the clone in a file manager.
- **Pull Now** fast-forwards the clone, then **mirrors** the active host's synced folders from it (deletes local-only synced files and replaces skill folders). Files you already synced and then removed on this machine stay deleted and are listed in the review tab; the next push removes them from the repository. A modal names incoming commits and the local-only files that will be deleted.
- **Reset to remote** discards local clone commits, matches origin, then copies into the active host's folders (same mirror confirmation).
- **Reset remote branch** wipes the active host's branch on GitHub and rebuilds it from this machine: type the exact branch name to confirm, and IDE Sync deletes the remote branch, recreates it empty, discards the local clone, and pushes the local folders from scratch. The previous remote backup and its history are gone; other IDE branches are untouched, and local files are never modified. If the upload fails, run **Push Now** to republish.
- **Open clone** reveals the clone directory in the OS file manager.
- **Sync Now** uses the same decision table as the scheduler: pull if origin is ahead or a never-synced machine already has nested clone files; otherwise push. If origin is ahead and this machine deleted synced files, those deletions are committed in the local clone and replayed onto origin before remote files are copied in, then pushed. A Sync Now pull is git-like: it updates tracked files and **keeps local-only** synced files (skills, MCP, settings, extras in a tracked skill). Files removed on this machine after a previous sync stay deleted (listed in the review tab when origin is ahead). If both sides changed the same file, an **editor tab** (`IDE Sync: Conflicts`) lets you keep local or remote per file. Fast-forward only — no content merge, except replaying a local deletion commit when origin is also ahead. **Reset to remote** still mirrors the clone, including files you deleted locally.
- When origin is ahead, the Sync tab shows a banner, the status bar shows remote updates, and a toast appears once until you pull or histories match again.
- Scheduled sync **never** shows the pull replace modal or the conflict tab: if a pull would be required it skips and records history `"pull required"`.
- **Stop Sync** aborts the in-flight run, restores local files that run changed on the active host, and can `git reset --hard` the clone to the SHA captured before copy.

Gist destination, one-shot Gist export/import, and the old Gist Mirror destination were removed in 2.0. Leftover `destination.type = gist` settings show a warning to connect a repository; there is no automatic Gist content migration.

The sidebar **Settings** tab asks for the token and then a repository from the list. It does not edit branch or path. Until the first **Push** or **Sync Now**, pull and scheduled sync stay on the saved branch (usually `main`). That move copies `main` onto `grok-build` (Grok Build), `devin` (Devin), or `antigravity` (Antigravity IDE), creates the other branches empty, deletes `main`, and clones again. A saved legacy `ideSync.destination.path` value is read once so the old folder can be promoted, then ignored — the destination path always resolves to `ide-sync`.

## Commands

| Command | Description |
|---------|-------------|
| `IDE Sync: Sync Now` | Fast-forward like git (keep local-only files; conflict tab if needed), then push when origin is not ahead |
| `IDE Sync: Stop Sync` | Abort in-flight push/pull/sync and undo local files from this run |
| `IDE Sync: Configure GitHub` | Set or update PAT and repository |
| `IDE Sync: Push Now` / `Pull Now` | Copy the active host's folders → clone → origin, or origin → clone → active host |
| `IDE Sync: Reset to Remote` | Discard local clone commits and replace synced active-host files from origin |
| `IDE Sync: Open Sync Clone` | Reveal the local git clone in the file manager |
| `IDE Sync: Show Status` | Show last sync metadata |
| `IDE Sync: Reset Extension State` | Clear token, sync state, local clone, and reset core settings |

Sync failures (push, pull, Sync Now, scheduled) offer a host-aware debug action when available. On Grok Build it can prefill Composer with a sanitized debug prompt and falls back to the clipboard. On Devin Desktop it copies that prompt for the Devin chat instead of invoking Composer commands.

## Sidebar

The **IDE Sync** activity bar view has two tabs:

### Sync

- Status card (relative last sync, direction, **files tracked** — the files the next Push would write, including private VSIX packages, vacant skill files refilled from the clone, and on Grok Build the skill-forge files that would be merged, predicted without changing disk — not a stale checksum count from an old sync). On first open the tab shows **Loading…** until sync metadata is hydrated — not a false “never synced” state.
- View title: **refresh sync status** only (localized in Italian when `cursorSync.ui.language` is `it`).
- **Sync Now**, then Push, Pull, Reset to remote, and Reset remote branch. Open clone and the active host’s data folder sit in a separate Folders row; they only reveal a directory
- Sync history, on the Sync tab: each row shows the date and time. A Push row also shows the host name (Grok Build, Devin Desktop, or Antigravity IDE), the number of files that Push wrote, and goal labels for what it published. Click a row to open its file list in the file panel (the same one used for commit and status files). Click a file there to open it in the editor. Delete one entry (trash icon) or **Clear** all via the control next to the History title (both ask for modal confirmation)
- Live progress with elapsed time and absolute percent on pull/push; large repo pushes upload Git trees in chunks to avoid GitHub timeouts

### Settings

Editable controls for schedule, the repository list, MCP sync, and UI language (English / Italian). Branch and path are not edited here.

## Settings (highlights)

Prefer `ideSync.*`; each key has a hidden `cursorSync.*` alias with the same behavior.

| Setting | Default | Description |
|---------|---------|-------------|
| `ideSync.destination.repo` | `""` | GitHub repository as `owner/name` |
| `ideSync.destination.branch` | `main` | Saved branch until the first Push or Sync Now. Then Grok Build uses `grok-build`, Devin uses `devin`, and Antigravity IDE uses `antigravity`. Not edited in the sidebar |
| `ideSync.destination.path` | `ide-sync` | Folder inside the repo; every host branch uses `ide-sync/`. A saved legacy per-host value is read once so the old folder can be promoted, then ignored. Not edited in the sidebar |
| `ideSync.schedule.enabled` | `false` | Periodic pull/push decision (pulls are skipped until confirmed) |
| `ideSync.schedule.interval` | `30` | With `intervalUnit` (`seconds` or `minutes`) |
| `ideSync.ui.language` | `en` | Sidebar UI: `en` or `it` |
| `ideSync.mcp.syncEnabled` | `true` | Include `mcp.json` / `mcp_config.json` (may contain secrets) |
| `ideSync.syncExtensions.autoInstall` | `true` | Prompt to install missing extensions on pull (never silent) |

See `package.json` `contributes.configuration` for the full list.

## Extension list sync

Push writes `extensions.json` (non-builtin extensions). Status checks and Sync Now rebuild that file from the host's installed-extensions manifest first, so an update is visible even when this window still has the previous version loaded. Each entry records whether it came from the store (`source: gallery`) or from a local package (`source: vsix`). Store extensions stay an id and version and are reinstalled from the marketplace. Local packages are copied into `vsix/` (up to 50 MB) and reinstalled from that file, so an extension you built yourself still arrives on the other machine. **`syncExtensions.autoInstall` defaults on**: Pull and Sync Now prompt **Install / Skip** for missing extensions (never silent). Turn it off for zero prompts. When `syncExtensions.autoUninstall` is on, extras not in the synced list are uninstalled without a second prompt.

## Security

- PAT stored only in VS Code SecretStorage and passed to git as `http.extraHeader`.
- Sync targets the GitHub repository you configure. Prefer a **private** repo, especially with MCP sync on.
- Usage analytics events never leave the machine: there is no network transport, parameter values (including raw error text and paths) are never logged, and a `reason` is reduced to an enumerated code before it is recorded locally.

## Diverged clone

Push, pull, and Sync Now refuse when the local clone and origin have diverged (fast-forward only; no force-push). One migration accident is repaired automatically: if the local host branch was copied from the other IDE branch before the empty host branch existed, and that exact local HEAD is still an ancestor of the other IDE branch, the clone resets the host branch to `origin/<host>`. Unique local commits and related divergent histories are never discarded. For those, use **Reset to remote** to discard local clone commits and replace synced files for the active IDE from origin, or **Open clone** and fix the git history yourself.

## Recovery

Failed pull/import rolls back partial file writes from automatic backups (last three snapshots retained).

## Reset

**Reset Extension State** clears the token, remote linkage, local git clone, cached extension list, and resets contributed `ideSync` / `cursorSync` settings (including extension install policy and MCP) to their defaults.

## License

MIT License.