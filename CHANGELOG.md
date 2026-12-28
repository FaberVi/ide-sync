# Changelog

## v3.3.1

### Changed
- Starting the first sync on a machine now asks how to proceed when the online backup already holds synced files: **Reset to remote** replaces every synced file on this machine with the online copy (local-only synced files are deleted, after the existing confirmation), or **Sync differences** downloads remote updates while keeping local-only files and then pushes local changes, exactly like a normal sync. When the online backup is empty (branch missing, placeholder-only, or a manifest with no files) or cannot be read, Reset is not offered at all — mirroring an empty backup would only delete this machine's files — and the run syncs differences. Machines that already completed a sync never see the choice; dismissing the dialog cancels the run. The sidebar status banner in the first-sync-only state now describes that choice instead of referring to Sync Now/Pull actions that the pane does not show.

### Fixed
- A host machine whose clone still sits on the deleted `main` with never-pushed sync commits (a Push that committed locally and then lost the race with the fleet migration deleting `main`) no longer wedges forever on "main is already gone, and the local clone does not match <host branch>. The clone was left in place." — the only button offered on such a machine (Start first sync) looped into the same refusal on every attempt. Before the adoption reclone destroys the clone, its unpublished HEAD is now preserved on the private repository as `ide-sync-backup/<host>-<full-sha>` (created only when unpublished commits exist, verified remotely via `ls-remote`, and reused on retry, so the branch can be inspected or deleted on GitHub afterwards). Machine files on disk are untouched and republish from disk after adoption. If preservation fails, the sync still refuses with the clone left in place; a clone owned by a staged-abort marker is never preserved or recloned under (its replay resets the phantom commit first, as before).
- The Pull, Reset to remote, and Sync Now confirmation panel no longer labels every incoming file "to update": files that do not exist on this machine yet are counted and listed separately as new/incoming files (created on Proceed), and only overwrites of existing local copies count as updates — on a near-empty profile a Reset now reads as thousands of new files instead of thousands of "updates". In a Reset to remote every incoming file counts as new, even when a divergent local copy exists, because the mirror discards local copies wholesale instead of updating them. The pull progress line also names the active host's folders instead of always saying Grok Build.

## v3.3.0

### Added
- Missing-tools recovery after pull: structured `missing-tools-report.json` in extension global storage (scoped by destination when available) lists every skipped hook or stdio MCP server — sync key, entry id, redacted command summary, missing binary/script, and reason — on Grok Build, Devin, and Antigravity. Pull/Sync completion offers **Fix with IDE Agent** and **Show Output** only when items were skipped; **IDE Sync: Fix Missing Tools with Agent** (`ideSync.fixMissingTools`) re-checks whether tools are still missing, offers optional per-OS `ideSync.toolInstallers` recipes in a confirmed terminal, copies a repair brief to the clipboard when possible, tries host Agent/Composer commands with `{ prompt }` / `{ query }` / string shapes only when accepted (never claiming injection when only the panel opens), and always opens a Markdown fallback on clipboard or handoff failure. Pull planning sorts synced scripts ahead of hook/MCP configs and treats only paths that will be written in the same pull as present for satisfiability checks while still reporting missing interpreters. Diagnostics redact URL embedded credentials, bearer/basic auth, `--password=` / flag secrets, env assignments (`FOO=bar`, PowerShell `$env:…`, `set …=`), and common API token prefixes (`ghp_`, `github_pat_`, `sk-`, `xai-`, `AKIA`) before Output, reports, or Agent handoff. End-to-end tests cover fresh Pull → dirty checksum → PATH install → re-Pull restoration and report clearing.
- GitHub Actions CI on `ubuntu-latest` and `windows-latest` (`pnpm run lint`, `build`, `test`) for pushes to `dev`/`main` and pull requests.
- Per-PC machine adaptation when pulling or pushing hooks, MCP configs, settings, and other text artifacts that embed profile paths: user home, `AppData`, `~/.cursor`, and related anchors are normalized to portable `${ideSync:…}` placeholders in the sync repository (while remaining backward-compatible with legacy repos that still store literal `C:\Users\…` paths), expanded to the current machine on pull, and hooks whose scripts or binaries are missing on the target PC are skipped locally with output-channel diagnostics instead of breaking Grok Build/Devin/Antigravity. Pushing merges hook and MCP configs so removing an unavailable entry on one PC does not delete another machine's copy from the remote repository.
- Status-preview and history file lists now show a per-state rollup on every folder row (for example "Local only · 13 remote only"), summing all descendant entries in that folder's subtree, so a collapsed or mixed folder reveals its contents without expanding it. Labels reuse the header count chips, so folder segments always add up to the totals shown above the list.
- New **Reset remote branch** command and sidebar button (danger-styled, next to Reset to remote) for wiping a host branch and rebuilding it from scratch: after typing the exact branch name to confirm, it deletes the active host's branch on GitHub, recreates it as the empty placeholder skeleton, discards the local clone, and republishes this machine's files via the normal Push flow. Preflights (default-branch refusal, incomplete enumeration or absent roots, blocked agent store) run before anything is deleted, local files are never modified, and a failed upload leaves an empty branch that Push Now republishes. Other hosts' branches are untouched.
- Grok Build skill sync follows exactly one canonical skills source, matching Cursor's own "Sync Skills for Cloud Agents" move: while the personal agent store holds a skill folder (`%LOCALAPPDATA%\Cursor\AgentStores\cursor_agent_stores\<store-id>\files\skills` on Windows, `~/Library/Application Support/Cursor/AgentStores/...` on macOS, `${XDG_STATE_HOME:-~/.local/state}/cursor/agent-stores/...` on Linux), that store is the only place sync enumerates or writes `skills/**` (the shadow copy is read only to detect divergence); a store holding only loose files is canonical only when `~/.cursor/skills` holds no skill folder; otherwise `~/.cursor/skills` is. The two are never merged or written together. Only an unambiguous personal store (exactly one `u<user-id>` or `t<team-id>-u<user-id>` directory with a `.sync` marker and a `skills/` subtree) is ever considered; session stores are ignored, when no store can be identified sync keeps the previous `~/.cursor`-only behavior, and a link-shaped or ambiguous personal store fails closed (incomplete enumeration, Push refused) instead of falling back.

### Changed
- Every host branch now uses the same repository layout: `README.md` plus `ide-sync/manifest.json` and the host's sync prefixes. Grok Build no longer publishes `cursor-sync/` or `sync-data/`, Devin no longer publishes `devin-sync/`, and Antigravity no longer publishes `antigravity-sync/`. A clone that still has one of those legacy folders renames it to `ide-sync/` and the next Push deletes the old folder. Empty placeholder branches use the same `README.md` + `ide-sync/.gitkeep` skeleton.
- Grok Build clone keys are now `grokbuild-user/` and `dot-grokbuild/`, and `manifest.json` records `"host": "grokbuild"`. Existing backups with `cursor-user/`, `dot-cursor/`, or `"host": "cursor"` are still read and rewritten on the next Push. Local folders stay `%APPDATA%\\Cursor\\User` and `~/.cursor` because that is still where Grok Build stores them.
- On a machine with no local sync folder, the Sync tab shows only **Start first sync**. Push, Pull, Reset, folder shortcuts, and Refresh appear after that folder exists and the first sync has succeeded.
- `minimatch` is now `^11.0.28`.
- Periodic auto-sync (`ideSync.schedule.enabled`, and the legacy `cursorSync.schedule.enabled`) now defaults to **off**: the scheduler starts only when the user explicitly enables it in Settings. Machines that never touched the option stop syncing on a timer after upgrading; an explicit user `true` is unchanged.

### Fixed
- Machine path adaptation no longer doubles path suffixes when mapping `C:\Users\…` profile prefixes to placeholders or foreign usernames.
- Hook availability checks treat `--data-dir` and similar directory arguments as optional: only the executable and script file must exist locally (so hooks still run on a fresh PC before the data folder is created).
- Hook command parsing now accepts inline `node -e` / `python -c` / `powershell -Command` / `cmd /c` invocations, flags before script paths, `-r` preloads, env-var path tokens, and preserves non-`command` hook entries.
- Local dirty detection for `hooks.json` compares using the same push merge as sync (clone bytes merged in checksums) so a pull that skipped unavailable hooks does not immediately show as modified.
- Foreign-profile adaptation skips doc templates like `C:\Users\<username>\…` and no longer rewrites `/Users/…` inside URLs.
- Grok Build root resolution fails closed when `HOME` or `USERPROFILE` is set but not a usable absolute path (instead of silently falling back to `os.homedir()`).
- Windows drive-root paths are rejected as Restart Manager lock-release targets even when the extension host runs on Linux or macOS.
- MCP configs (`mcp.json` / `mcp_config.json` on Grok Build, Devin, and Antigravity): unavailable `stdio` servers are skipped locally on pull while HTTP/SSE/URL transports stay; push merges like `hooks.json` so other PCs' servers are preserved; pull completion notes when hooks or MCP servers were skipped.
- Path containment checks on Windows now normalize extended-length `\\?\` realpath spellings so sync-key open/diff, VSIX installs, and scope confinement work on GitHub Actions and other runners that return those paths.
- Push and Sync no longer leave skills on the remote when a skill was removed while the IDE was closed: vacant-refill used to copy the remote skill back into an empty local shell before mirror-delete, and the vacant guard then skipped deleting it. Sync state now detects offline skill deletions (missing or vacant canonical folder with prior checksums or pending deletions) and publishes the removal instead of refilling.
- Deleting a host branch on GitHub no longer leaves a phantom "updates available" state that survives every refresh: fetches now prune stale remote-tracking refs, so the behind/ahead relation is computed against refs that actually exist on the remote. A Push after a manual branch deletion also recreates the missing host branch as the empty placeholder skeleton (Pull and status probes never write to the remote; they report the clone as empty instead of acting on stale local state).
- Manual refresh now also fast-forwards the local clone's worktree to origin when the clone is behind (clean worktree only; machine files are never touched), so previews stop presenting the stale checkout as the remote copy after remote-side wipes or deletions, and a following Push is no longer blocked by the stale behind state.
- Push no longer refuses forever after a successful first Push when stale shadow skill copies diverge but the agent store holds its own copy of every divergent key: the shadow guard (and the preview gate and Synced indicator, which mirror it) now blocks only keys with no store counterpart, whose mirror-deletion would actually publish a loss. Divergent shadow copies with store counterparts are ignored by Push — the store is canonical — and can still be cleaned up with the Resolve Divergent Shadow Skills action.
- When a host branch no longer exists on the remote, ensuring the clone now also clears the local mirror (empty index and worktree, HEAD on the host branch) instead of leaving the last checkout in place: the status preview and Synced indicator hash the clone worktree, so they no longer present files of the deleted branch — or of whatever branch the clone happened to sit on — as remote files for a branch that does not exist. Local branch refs are preserved; a later Push recreates the branch and republishes from this machine. This also heals clones left on the wrong branch with stale tracking refs (for example a Devin clone still sitting on `main` with a legacy sparse-checkout pattern).
- A missing destination (or token) is now visible instead of silent: the Sync tab shows a setup-warning banner linking to Settings, the status bar stays on the gear/"Setup" state, and the status preview refuses with an explicit reason instead of presenting the last clone snapshot as current remote truth. Previously, deleting the destination from settings left probe/scheduler skipping silently forever while the panel kept showing repository, counts and diffs from stale persisted state.
- Manual refresh (and the timer probe) now also clears the clone mirror when the host branch no longer exists on the remote (previously only Push/Pull preparation did), so a plain Refresh no longer keeps presenting a deleted branch's checkout as remote files. Probe failures (network, authentication, invalid token) are recorded and surfaced — a "Remote unreachable" banner in the Sync tab, a non-OK status bar carrying the error, and a refused preview with an explicit reason — instead of silently leaving the last snapshot on screen.
- In status-preview and history file lists, files present in the remote copy but absent on this machine were labeled "Missing locally" / "Assente in locale", which hid the consequence: a Push mirror-deletes them from the repository. They are now labeled "Remote only" / "Solo nel remoto" (symmetric to "Local only"), with a tooltip spelling out that Push deletes them remotely and Pull restores them locally.
- Reset to remote deletes the local git clone after the GitHub token is accepted, then clones origin again. A dirty, partial, or leftover clone is not reused.
- Pull no longer fails with `could not fetch … from promisor remote` when the local clone is blobless and Git needs a missing file. Manifest probes, sparse-checkout, reset, and merge now use the stored GitHub token instead of asking for credentials with prompts disabled.
- When the remote still has both the live host folder (`cursor-sync`, `devin-sync`, or `antigravity-sync`) and a richer leftover such as `sync-data`, promotion copies files that exist only in the richer leftover and replaces overlapping stub copies such as `settings.json` and `extensions.json`. The canonical `manifest.json` is re-attested for those files, so Pull and Reset to remote restore the historical settings and extension list instead of the 3-file stub. A later 3-file `cursor-sync` no longer hides the full historical backup, and Reset to remote no longer mirrors that stub over local skills, hooks, MCP, settings, or extensions.
- Push no longer fails with `pathspec 'sync-data' did not match any files` after promotion removes leftover folders from a sparse clone. While those leftover folders are still on HEAD, Push also refuses to publish a machine that is missing files the merged backup still holds.
- After Pull restores a leftover backup, Push no longer refuses because a superseded private `.vsix` was pruned in favor of the package already installed on this machine. A stub machine that is still missing the backup files stays refused.
- Pull, Reset, and Push re-apply the `ide-sync` promotion after `git reset --hard` / `git clean`, so a legacy clone is not left looking at a folder the reset just removed.
- Legacy folders and mixed `cursor-user` / `dot-cursor` trees are merged into the canonical layout before any delete. A stub `ide-sync` no longer wipes a richer leftover folder.
- `git add` no longer fails on a canonical-only clone when the legacy folder names were never in the repository.
- Leftover `main` adoption covers Devin and Antigravity, missing host branches, matching SHAs, and unpublished clone commits. Pull reports a failed migration instead of returning silently.
- Extension install after Pull/Reset reads `extensions.json` through the clone index, including leftover `cursor-user` copies. Sync-state checksums rewrite legacy Grok Build keys on load.
- Refresh sync status waits for the remote probe, then redraws the sidebar from the folder that is actually on the clone (`cursor-sync` until `ide-sync` is promoted). A previous sync error no longer sticks on the status bar after a successful refresh.
- Clone entries that cannot be read safely (symlinks/junctions or special files at sync-key paths — including a junctioned folder hiding a whole skills tree or scope — duplicate case-variant spellings of one key, unreadable store components) are now treated as present-but-unreadable instead of remotely deleted: Pull refuses before planning deletes around them, and Push refuses on link/collision entries and before writing through a junctioned clone folder, rather than mirror-deleting the local copies.
- A hand-edited `destination.branch` that differs from the default branch only by case (`Main`), names another IDE's sync branch, or is spelled with non-ASCII lookalikes is no longer trusted as-is — in settings reads and writes alike; sync falls back to `main` (or the host branch after migration) instead of forking onto a lookalike branch.
- Scheduled sync failures are recorded consistently (history and telemetry, no toast) across Push, Pull, auth failures, and scheduler-level conditions (pull-required and persistent tick errors, once per distinct reason), and consecutive identical scheduled failures are recorded once instead of flooding history every tick; the dedupe resets after any successful or cancelled run.
- When the agent store holds only loose skill files while `~/.cursor/skills` holds skill folders (or the store holds only linked skill folders), skills now fail closed instead of falling back to the shadow copy, which would have mirror-deleted the other side's remote keys.
- Empty host branches no longer deadlock on Devin/Antigravity: clone attestation no longer writes a hostless `manifest.json` for a `.gitkeep`-only placeholder, and a freshly attested manifest now records the active host.
- Legacy promotion no longer strands a sole leftover folder (for example `sync-data` next to an attested `ide-sync/` stub on a Devin branch): its missing files now merge into `ide-sync/` instead of being deleted with only manifest entries carried over.
- Devin denylist matching is now case-insensitive (`HISTORY/`, `NODE_MODULES/` and similar casing variants no longer slip into skills trees on Windows/macOS), matching Antigravity.
- Mixed-case files pushed from Windows (`SETTINGS.JSON`, `MCP.JSON`) stay allowlisted and MCP-gated on every machine, and clone keys with segments that cannot round-trip on Windows (colon, trailing dot/space, control characters) fail closed consistently.
- Devin and Antigravity layout resolution now rejects drive-less rooted `USERPROFILE`/`APPDATA` values on Windows, like the Grok Build roots already did.
- Devin Desktop on Linux now resolves its User folder under `$XDG_CONFIG_HOME` when set (VS Code user-data semantics for this VS Code fork), instead of always using `~/.config`.
- A machine with only the legacy (pre-2.0) Antigravity data folder now fails push closed instead of publishing an empty Antigravity profile.
- Clone promotion now checks the manifest host guard before merging, renaming, or deleting legacy folders. The Grok Build file-tree prefix promotion (`cursor-user/` → `grokbuild-user/`, `dot-cursor/` → `dot-grokbuild/`) only runs on the Grok Build host; manifest keys instead follow `canonicalSyncKey` / `canonicalizeSyncKeyCase` in attestation on every host.
- README now documents the canonical `ide-sync/` folder and per-host branches consistently with the extension.
- Skills edited only in the personal agent store were invisible to local-changes preview and never reached Push, even though the IDE loads them from there. While the store is canonical they now enumerate, hash, publish, and restore from the store under the existing `dot-grokbuild/skills/**` keys (including `__pycache__`, denylist, artifact, symlink, hardlink, and size-limit handling), and the shadow `~/.cursor/skills` copy is never enumerated as sync entries, written, or deleted by sync itself (it is read only to detect divergence so Push can refuse; the pre-existing skill-artifact migration still maintains snapshot artifacts under `~/.cursor/skills`). Push still refuses — before writing anything to the clone — when a divergent shadow skill file exists in the remote copy, so it can never be mirror-deleted by accident.
- On macOS, structural case folding (denylists, skill-artifact and skill-folder names, path containment) now follows the actual home volume instead of assuming every APFS volume is case-insensitive: a case-sensitive APFS volume keeps `History`, `SKILLS`, and similar names distinct, like Linux. The verdict is probed once per session and cached; inconclusive probes keep the previous always-fold default.
- Devin Desktop on Linux: the agent configuration directory no longer assumes the backend ignores `$XDG_CONFIG_HOME`. When the variable is set, sync now uses whichever of `$XDG_CONFIG_HOME/devin` or `~/.config/devin` actually exists on disk (XDG first when both do), so enumeration and Pull follow the directory Devin itself created instead of an absent lookalike. With neither present (Devin never run yet) the legacy `~/.config/devin` default is kept.
- The local-changes preview's "unavailable" message no longer lists problems that did not fire (the misleading `0 ... could not be hashed; 0 ... were skipped` prefix is gone) and follows the sidebar language (Italian/English) like the rest of the panel; the Push shadow-divergence refusal is localized the same way.
- When divergent shadow skill copies block the preview and Push, the panel now offers a **Remove divergent shadow copies** action (also available as the `IDE Sync: Resolve Divergent Shadow Skills` command): after a confirmation naming the count, it deletes the remote-held divergent files from `~/.cursor/skills` whose canonical agent-store counterpart exists, and prunes the skill folders they empty, so Push can proceed without manual cleanup. Files that exist only in the shadow copy and the remote (no agent-store copy) are never removed by the resolution — the next Push would otherwise mirror-delete the last copies from the repository — and the action instead directs the user to Pull first, which imports the remote copy into the store. The agent store and clone copies are never touched by the resolution.

- First Push on Devin could fail with `Could not update local git clone: ENOENT … rename …` when the clone held a legacy folder (`devin-sync/`, `sync-data/`, …) in its HEAD tree but not on disk (sparse-checkout set does not repopulate an empty index, e.g. after the clone mirror was cleared). Legacy promotion now materializes the folder from HEAD before renaming it to `ide-sync/`, or skips the rename with a logged warning instead of aborting the sync; the same guard covers the Grok Build prefix renames, and filesystem failures during clone preparation are now reported as `FILE_SYSTEM_ERROR` instead of `NETWORK_ERROR`.

- After a host branch is deleted on GitHub and later recreated as the empty placeholder, Sync Now on a machine whose clone still holds the pre-deletion local branch failed with a bare `Sync failed: diverged`: the local and remote histories share no merge base, and the unrelated-branch repair only adopted origin when the local tip was preserved by another host branch. The repair now also adopts origin when it is the empty placeholder skeleton (no synced files to lose; the previous local tip is kept in a preserve ref), so the first Push can republish from this machine. Sync Now also shows the full diverged guidance instead of the bare `diverged` reason.
- After a successful first Push onto an adopted host branch, the sidebar could keep showing `owner/repo@main`: the migration flag (`mainBranchMigratedFor`) is written to both the sync-state file and globalState, but a whole-object state save built from a pre-migration snapshot could lose the state-file copy while the globalState copy survived — operations kept working via the globalState fallback, yet the destination label (and the next success save) only ever saw the saved pre-migration branch. Loading sync state now heals the flag from globalState when the file lost it, so the next save persists it again and the label shows the host branch (`@devin`, `@grok-build`, `@antigravity`).

## v3.2.5

### Fixed
- Pull and Reset to Remote on a new machine no longer stay on a leftover `main` and the default `cursor-sync` folder. The host branch is resolved from the remote default (`git ls-remote --symref`), Pull adopts it without a modal, and the operation fails closed instead of applying the virgin machine's own `cursor-sync` files. If the default folder is missing on the host branch, the clone switches to the folder that actually holds `manifest.json` (for example `sync-data`).

## v3.2.4

### Fixed
- Reset to Remote and Pull on a new machine now follow the already-migrated host branch even when a later push recreated `main`. If GitHub's default branch is already `grok-build`, `devin`, or `antigravity`, the leftover `main` is ignored instead of stopping with `main was kept: grok-build already exists and does not match main`.
- A new machine that never set `destination.path` no longer looks in the default `cursor-sync` folder when the repository actually stores the backup in another folder (for example `sync-data`). After the host branch is checked out, the clone adopts the only folder that contains a `manifest.json` and saves that path. An explicit user path is left unchanged.
- Push refuses to publish `main` when the repository default is already a host branch, so a virgin machine cannot recreate or advance the leftover `main`.

## v3.2.3

### Fixed
- Reset to Remote on a new machine no longer dies with `fatal: ambiguous argument 'refs/remotes/origin/main'` when the repository has already left `main` for the host branch. Grok Build adopts `grok-build`, Devin Desktop and Windsurf adopt `devin`, and Antigravity IDE adopts `antigravity` — never another host's branch, even if that is the only remote ref left. The reset persists the migration flag so later Push/Pull stay on it, and refuses a git reset onto a missing remote-tracking ref instead of passing it to git.

### Changed
- `minimatch` is now `^11.0.20`.

## v3.2.2

### Fixed
- A host joining a repository whose migration already completed (or a fresh repository) no longer recreates `main`: when `main` and the host branch are both missing, the migration now creates the host branch as an empty placeholder and adopts it instead of postponing while the sync pushed ahead on the saved branch. Previously the clone silently seeded the recreated `main` from the default branch of another host, so Antigravity content landed on `main` — mixed with a stale copy of the Grok Build tree — and the migration could never complete afterwards because the other hosts' branches already held real content.
- Scheduled syncs now run the branch migration too, before deciding the sync action. Non-interactive runs adopt a missing host branch on their own (a non-destructive operation: `main` is already gone and only empty placeholder branches are created) but always wait for an interactive sync before moving and deleting `main`, which keeps legacy repositories on `main` until then. A failed migration skips the tick instead of syncing on the wrong branch.
- Pull and Reset to Remote run the same migration check as Push, so a mirror pull cannot start from the wrong branch while the host still resolves to the legacy saved branch on an already-migrated repository.
- The adoption confirmation no longer claims it will move and delete `main` when `main` is already gone: it now describes switching to the host branch and creating the empty placeholders.
- The adoption no longer wedges on the very clone arrangement the missing-branch fallback creates. The clone check required the clone to sit exactly at the host branch tip, but activation-time operations can build the clone before the migration ever runs — with `main` gone, the checkout fallback seeds it from the default branch of another host, so the check could never pass and every scheduled sync was skipped forever. The clone is now accepted when every commit in it is already published on some remote branch (the reclone then destroys nothing unpublished), while local-only commits — an in-flight staged deletion or work never pushed — still fail closed.
- The reclone no longer dies on the line-ending artifact a fresh clone is born with on Windows. The clone's initial checkout ran before the extension could write `core.autocrlf false` into the clone config, so on a machine with global `core.autocrlf=true` the root files (e.g. `README.md`) materialized as CRLF and stayed permanently "modified"; the host branch checkout then aborted with "Your local changes … would be overwritten by checkout" whenever the target branch touches those files — and since the migration always reclones, the adoption could never complete. The clone command now carries `-c core.autocrlf=false`, so the initial checkout is already clean.
- The migration confirmation no longer claims it will create empty branches for hosts that already have theirs. The modal named every other IDE branch regardless, so joining a repository where the other hosts were already migrated announced a creation that never happens; it now names exactly the missing branches, and when none are missing it says the existing branches are not touched. The confirmation button also interpolates the host branch again instead of showing a literal `{host}`.

## v3.2.1

### Added
- A completed Push stores its host, the number of files that Push wrote, and short goal labels (settings, skills, VSIX, and the other synced categories) on the existing Sync tab history row. The row still opens the file list.

### Fixed
- Devin and Antigravity enumeration now honors the perimeter exemption for internal links: a symlink or junction whose resolved target is published through another synced tree (including a dangling installer junction into `~/.agents/skills`) is skipped instead of making every push incomplete. Links that escape the synced trees, resolve through an outward intermediate junction, land in denied subtrees, loop, or cannot be verified still fail closed.
- The sidebar files-tracked count matches the files the next Push would write. It includes private VSIX packages that packing would add, skill files a vacant folder would refill from the clone, and on Grok Build the skill files skill-forge migration would merge, and it leaves out snapshot artifacts migration would drop. Refreshing the sidebar does not pack, refill, or migrate. On Antigravity, `~/.gemini` contributes only its root `AGENTS.md` and `GEMINI.md`, and a config copy that is the same file on disk is counted once.
- Skill-forge promotion does not write outside `skills/`. A workspace whose derived name escapes that folder (`..-workspace`, or a Windows name whose trailing dots or spaces collapse) or whose target is a symlink or junction is not promoted. Hard-linked snapshot files are not copied into the skill, and the sidebar prediction follows the same rules without writing.
- A synced tree root or scoped file that is itself a symlink or junction (`~/.agents/skills`, `~/.devin/rules`, `.skill-lock.json`, `config.json`) can no longer attest to its own publication: only trees and files the enumeration actually walks count as published, so those arrangements fail closed again instead of silently dropping the whole subtree from the sync set and mirror-deleting its remote copies.
- Skill-forge migration never destroys unmerged content. When the merge is refused or a junction blocks part of it, the workspace and its snapshot dirs stay in place (logged) instead of being deleted with the only copies. Orphan snapshot relocation strips symlinks and hard-linked files first: a relocated symlink would make every push fail closed, and a relocated hard-linked file would publish content the hard-link protection keeps out of skills.
- Same-file detection for the Antigravity `AGENTS.md`/`GEMINI.md` pair now uses the inode identity, so hard-linked copies count once as documented (realpath alone cannot detect hard links).
- The sidebar count no longer double-counts a vacant skill that migration would fill first, and vacant-refill prediction skips keys the enumeration would exclude.

## v3.2.0

### Added
- Antigravity IDE is a third sync host (post-2.0 layout only), on its own `antigravity` branch under the default `antigravity-sync` folder. It syncs the `Antigravity IDE\User` folder (settings, keybindings, snippets, extensions, VSIX packages), `~/.gemini/config` (skills, rules, markdown agents, `hooks.json`, `config.json`, and the MCP-gated `mcp_config.json`), the root `AGENTS.md`/`GEMINI.md` under `~/.gemini` and inside `~/.gemini/config`, and the cross-vendor `~/.agents` skills plus `.skill-lock.json`. Machine-bound state stays local: `projects/`, `plugins/`, builtin content, logs, history, and the `.migrated` marker. Inside `~/.gemini/config/config.json`, the machine-local `plugins` section and `userSettings.remoteControlHostname` are stripped from the synced copy. The first Push or Sync Now creates the empty branches for the other hosts alongside the Antigravity one, and a repository manifest written by another host (or without a host) blocks Antigravity sync instead of adopting its files.

### Fixed
- A mirror pull no longer wipes a skill folder that contains files you chose to **keep local** in the conflict editor: the keep decision now also applies to the skill-folder replacement step.
- Vacant skill folders refilled from the clone before a pull are recorded in the sync journal, so cancelling the pull (or a rollback) restores the empty folder instead of leaving the skill silently repopulated. The same refill is journaled on push.
- Sync state no longer advances checksums for files that were skipped because their path crosses a symlink/junction or because a delete could not be applied: a later status check will not claim those files are in sync.
- A failed push after the remote update no longer keeps a stale clone-reset marker in the journal: the marker is cleared only after the new sync state is saved. A failed final push in Sync Now now resets the clone to the pre-sync commit, like a failed pull.
- Intentional (user-deleted) files are also filtered out of the delete lists, so a mirror pull cannot resurrect them as pending deletions.
- GitHub API paths now percent-encode owner, repository, and branch segments, and repository names are validated both in settings parsing and in the sidebar before they are saved.
- A rejected GitHub token during sync start is recorded in history instead of ending the operation silently; history-write failures and command-handler errors are logged instead of swallowed; a partial rollback is reported in the log.
- The sidebar Connect button label now follows the real token state, refresh listeners cannot stack up when the view is re-resolved, and the registered `revealSidebar` commands are declared in `package.json`.
- Token setup is safer: the entered token is validated before it is stored (a cancelled or rejected entry never clobbers or deletes a working/replaced token), rate-limited 403 responses no longer count as dead credentials, and concurrent configure prompts are serialized. Sync state is written atomically through a serialized chain, corrupt state/history files are quarantined with a log line instead of silently resetting baselines, and history writes are atomic too.
- Push and deletion staging refuse to mirror-delete against incomplete enumerations (linked, unreadable, oversized, or absent local roots and skills still vacant after refill), staging rechecks that each deletion is still absent right before recording it, and pull revalidates local files after the confirmation panels so edits made while deciding are never overwritten silently. Clone files are checksum-verified before pull writes them, and unreadable clone files block mirror planning instead of reading as remote deletions.
- The main-to-host-branch migration no longer strands itself: a rollback that leaves an adopted host branch (or cannot restore `main` as default) fails the Push for a later retry instead of advancing `main` past it, other branches are deleted on rollback only when their SHA still matches the one recorded at creation, and branch SHAs are re-read immediately before `main` is deleted.
- Sync Now staged-deletion recovery is bound to its clone/branch and verified against HEAD before replaying a reset; a failed replay stops the run, and any failed compensating reset now persists the recovery marker.
- Debug failure prompts redact more credential shapes (URL userinfo, Authorization schemes, JWTs, labelled secrets) and more path forms, and native git authentication failures now offer the reconfigure-token action.
- Remote extension lists that are empty or unparseable can no longer uninstall installed extensions (including this one), and repository identities compare case-insensitively everywhere, so changing only the letter case of `owner/repo` no longer loses the migration state or resets the sync base.
- Token handling is now fail-closed end to end: a 403 is never mistaken for a dead token (only rate-limit evidence keeps the token as pending; other 403s surface as forbidden), secret writes are serialized so a concurrent prompt cannot clobber a just-validated token, a token validated for one repository is never reused for another, and a destination change while creating a repository aborts without storing anything. A quiet background auth probe no longer deletes a rejected token. Cancelled syncs record history like other outcomes instead of vanishing from it.
- Clone verification checksums the stored bytes exactly as written instead of re-stripping with the receiving machine's key list, so machines with different `excludeJsonKeys` no longer false-alarm on intact clones; a manifest entry without a checksum now fails closed. The staged-abort recovery marker is versioned with repository identity and the phantom commit, replay resets only when HEAD is exactly that staged commit, and a diverged clone stops the run instead of being reset.
- Pull revalidates the plan after the confirmation panels (including skill-folder wipes) and aborts on any drift; intentional deletions are no longer inferred from an incomplete local enumeration. Local-delete and file-open paths refuse to follow junctions out of the sync roots, and a remote extension list with dropped entries can no longer drive uninstalls or be cached as authoritative.
- JSONC settings files (comments, trailing commas) now have excluded machine-local keys stripped textually instead of syncing verbatim, and restoring them never overwrites an existing non-object parent value.
- Path-lock recovery asks before closing any process automatically, stops after a bounded number of forced rounds instead of prompting forever, and re-verifies a locking process's executable path before killing it (a reused PID is never killed on name alone). Atomic writes fsync before the rename and serialize case-variant spellings of the same path on Windows.
- Corrupt sync state/history now drops only the malformed entries instead of quarantining the whole file, history loading never breaks the sidebar on a locked file, and state clearing, saving, and quarantine all share one serialized chain per file.
- Pull refuses a clone that has synced files but no `manifest.json` (their bytes cannot be verified), skill-folder wipes are deferred when the local enumeration is incomplete, and the apply step re-checks each file's current content — including machine-local JSON keys — right before writing, so edits made while a confirmation panel was open are never silently overwritten.
- Failure debug prompts now sanitize the toast message itself (not just the copied prompt), redact PEM private-key blocks and Digest-auth parameters, and the file diff view confines both sides by realpath under the active host's roots.
- Recovery from an aborted staged deletion now stops instead of discarding its marker when the pre-stage commit is gone, and branch names from settings are validated before they reach git argv.
- Hardening from repeated adversarial review rounds: clone reads refuse symlinks and post-read identity changes, a hard-link firewall blocks files linked in from outside the sync roots, JSONC machine-local keys are restored textually so comments survive a pull, lock recovery never kills on an unverifiable process identity (including Electron helper processes of the running IDE), and local state mutations are serialized through one chain so concurrent saves cannot lose updates.

### Changed
- The `engines.vscode` floor is lowered to `^1.107.0` (with `@types/vscode` aligned) so the VSIX installs on Antigravity IDE 1.107; Grok Build and Devin Desktop satisfy the range unchanged.
- Usage analytics no longer sends anything over the network: the hardcoded GA4 measurement secret was removed from the bundle and events are recorded locally only, with `reason` values reduced to enumerated codes (raw paths and git error text are never logged). Remote analytics would need a server-side proxy.

### Notes
- Upgrade every synced machine together, as before: an older version's push mirror-deletes clone files it does not know, including the Antigravity prefixes.
- The GA4 secret that shipped in earlier builds must be treated as compromised and rotated in the GA console; removing it from the bundle does not un-publish it.

## v3.1.0

### Added
- Devin sync now covers the user data that was left behind: global rules (`~/.devin/rules`), the agent config (`config.json` with permissions, theme, hooks, and model choices), hook scripts (`hooks/`), Windsurf legacy skills, rules, and global workflows plus the user-written `memories/global_rules.md`, and the cross-vendor `~/.agents` folder (skills and `.skill-lock.json`) under the new `dot-agents/` prefix. Pull, local deletes, sidebar file preview, and skill-folder protection all understand the new scope.

### Fixed
- Private VSIX packages no longer pile up: when a new version of a vsix-installed extension is packed, superseded versions of the same extension id are pruned from the synced `vsix/` folder and the push mirror removes them from the repository. Packages of other or uninstalled extensions are never touched. Machines still running an older version re-pack it on their next push until the fleet upgrades.
- The Codeium MCP config was never synced: the pattern resolved to `~/.codeium/mcp_config.json`, but Windsurf writes `~/.codeium/windsurf/mcp_config.json`. Both paths are now covered and MCP-gated, so turning MCP sync off still preserves the remote copies.
- Skill wipe, skill restore, and pull-side file deletes never follow symlinks or junctions: a linked skill folder is skipped with a log line instead of deleting the link target's content. The operation-level refusal is now scoped to links escaping the sync perimeter: junctions whose target lives inside the synced scope roots (notably the Devin skill installer layout, where `~/.codeium/windsurf/skills/*` are junctions into the canonical `~/.agents/skills`) no longer block the whole sync — the linked entries are skipped by enumeration and the content syncs through the real folder. Dangling links classify by their final chain path, so installer layouts that create junctions before their targets no longer block sync; outward-pointing links and resolution loops still refuse the operation.
- Secret-material file names (`.env*`, `*.pem`, `*.key`, keypairs, certificate stores) are excluded from every synced Devin tree.
- The agent `config.json` syncs without its machine-local `shell` section; each machine keeps its own shell setup state. On debug toasts, a Windsurf host names itself instead of Devin Desktop.

### Notes
- The synced agent `config.json` and hook commands can contain machine-specific absolute paths (home directory, user name). They sync verbatim: useful between machines with the same user layout, review them after a pull onto a different one.
- JSON key stripping (the machine-local `shell` section, `python.defaultInterpreterPath`) applies to strict JSON only. A JSONC file with comments is left verbatim — a pre-existing limitation of the exclude-keys mechanism. The Devin CLI writes plain JSON, so the agent config is covered in practice.
- Rules, memories, and hooks are user content like MCP configs: keep the destination repository private.
- Session plans (`~/.devin/plans`) and Cascade memory blobs (`memories/*.pb`) are deliberately out of the sync set: plans are ephemeral plan-mode artifacts that would accumulate and propagate across machines, and the `.pb` memories are auto-generated encrypted blobs bound to local projects and paths. `~/.devin/skills` is not covered either because Devin never reads it — global skills live in the agent config folder and `~/.agents/skills`, both covered. Machines that synced those keys with a development build see them removed from the repository by the first push after the upgrade; the local files stay on disk.
- minimatch is raised to 11.0.12 and unified across the tree: the direct dependency and the `@vscode/vsce` override pin the same version.
- Upgrade every synced machine together. An older version's push mirror-deletes clone files it does not know, including the keys introduced here.

## v3.0.4

### Fixed
- Push and pull no longer stay stuck when the local host branch was accidentally created from the other IDE branch before the empty host branch existed. The clone is reset to `origin/<host>` only when the mistaken local HEAD is still an ancestor of the other IDE branch; unique or related histories are left for manual repair. Divergence errors now warn that Reset to remote can delete local-only synced files.
- Sync failure debug actions follow the IDE that is running. Devin Desktop offers a Devin Desktop action and copies the debug prompt for its chat instead of offering Grok Build or invoking Composer commands. Grok Build keeps the existing Composer flow.

## v3.0.3

### Fixed
- The other IDE branch is a root commit with only `.gitkeep`. GitHub rejects an empty tree (`Invalid tree info`) and rejects deleting that file (`Not Found`), which stopped the move and left `main` in place.
- The VSIX installs as `fabervi.cursor-sync`, so it replaces the extension that is already running. The package file name stays `ide-sync-<version>.vsix`.
- Rejected GitHub tokens are restored or cleared instead of replacing a working PAT. Create repository no longer saves `destination.repo` until GitHub accepts the new repo.
- Branch migration rolls back branches created in a failed attempt and continues sync on the saved branch. The local clone is re-checked after you confirm.

### Changed
- Settings ask for a GitHub token, then a repository chosen from the account's list. Branch and path are no longer edited there. Grok Build syncs `grok-build` and Devin syncs `devin` after the first Push or Sync Now moves `main` onto that branch, creates the other branch for the other IDE, deletes `main`, and clones again. Until that move, pull and scheduled sync stay on the saved branch. A clone that is not an exact copy of `origin/main` postpones the move and that sync continues on the saved branch. If GitHub refuses the default-branch change or the `main` delete, branches created in that attempt are removed and sync continues. A local clone that does not match the host branch after `main` is already gone is left on disk.
- `pnpm run package` writes `ide-sync-<version>.vsix` while the npm package name stays `cursor-sync` for extension id `fabervi.cursor-sync`.

## v3.0.2

### Changed
- npm/VSIX package name is **ide-sync** (`ide-sync-<version>.vsix`). `displayName` stays **IDE Sync**; marketplace extension id stays `fabervi.cursor-sync`. Default GitHub folder name inside the repo remains `cursor-sync`.

## v3.0.1

### Removed
- Chat and conversation backup is gone on Grok Build and Devin: the Chats tab, chat commands, chat settings, encryption, and the import stack. The next push deletes leftover `cursor-chat.json` and `chat-bundles.json` from the clone. Conversations already on disk stay where they are. File rollback for a failed sync is unchanged.

### Changed
- User-facing copy names the Cursor-line host **Grok Build** (sidebar, settings, errors, progress). Extension ids, sync keys (`cursor-user/`, `dot-cursor/`), and on-disk paths (`Cursor/User`, `~/.cursor`) are unchanged. Host detection treats `appName` values that contain `grok` like `cursor`.
- The sync set is fixed in code: IDE settings, keybindings, snippets, installed extensions and their VSIX packages, hooks, MCP, subagents, and installed skills. Rules, commands, tasks, and `cli-config.json` are no longer published. Pull does not write those leftover clone files back, and it does not delete the local copies. A saved `enabledPaths` value is ignored. MCP sync defaults to on; turning it off still keeps a remote `mcp.json`. `hash-wasm` is no longer a dependency.
- README describes IDE Sync as a standalone multi-IDE product (no upstream fork references). Historical `docs/` pages that covered chat import are marked retired at the top; they are not republished with the VSIX
- Sidebar tabs and the Sync and Settings panes sit further in from the panel edges.
- The sidebar notice for large local folders that stay off the sync set is a closed row (title and count). The folder list opens only when that row is expanded, and stays open across sidebar refreshes. File counts sit clear of the list scrollbar. Clicking a folder still opens it. Sync, Push, and Pull still ask before continuing. Scrollbars in the sidebar and the other sync panels use the same thin dark thumb.

### Fixed
- Sync sidebar "reopen conflicts" opens the conflict editor again when the tab was closed, refreshes the banner when conflicts are cleared, and explains when nothing is pending
- Reset Extension State clears every contributed `ideSync` / `cursorSync` key, including `syncExtensions.*` and `mcp.syncEnabled`

## v3.0.0

### Added
- IDE Sync runs in Cursor and Devin Desktop. The public name is IDE Sync. Settings and commands use `ideSync.*`, and the existing `cursorSync.*` names stay as hidden aliases. The extension id remains `fabervi.cursor-sync`.
- Devin Desktop syncs a separate folder (default `devin-sync`) with a fixed child-path set (IDE settings, extensions, hooks, agents, skills). It does not walk the Devin parent directory, copy `sessions.db` or `state.vscdb`, or sync conversations. A repository folder written by the other host is refused.
- A sidebar notice lists local folders outside the sync set that contain at least 500 files. Sync, Push, and Pull ask before continuing so those folders can be reviewed first.

### Changed
- GitHub repository renamed to [FaberVi/ide-sync](https://github.com/FaberVi/ide-sync). The npm package name stays `cursor-sync` so the marketplace extension id remains `fabervi.cursor-sync`.
- README and `ideSync.*` palette commands match 3.0 (install docs, settings table, `ideSync.configured` enablement on sync/push/pull)
- Dependencies: `@types/node` 26.6.11, `@vscode/vsce` 4.1.1, `vitest` 5.1.2, and `minimatch` 11.0.10. `@types/vscode` is pinned to 1.125.0, the newest published types that are not newer than `engines.vscode` `^1.128.0` (`1.128.0` was never published, and `^1.128.0` resolved to 1.134.0). vsce's nested `minimatch` 10.2.6 is forced to 11.0.10. The VSIX still installs on Cursor and Devin Desktop 1.128+. Sync globs still call `minimatch(path, pattern)`.

## v2.2.7

### Added
- Status file lists (local changes, incoming remote files, and the other lists in that panel) show a collapsible folder tree.

### Fixed
- Sync no longer crashes with “Maximum call stack size exceeded” while scanning `~/.cursor`. Large folders outside the include globs, such as `skill-forge-workspaces`, are not walked, and directory listings are appended without spreading them onto the call stack.

## v2.2.6

### Added
- Local, incoming, and diverged file-list rows open a remote-versus-local diff when both sides exist. Added, removed, local-only, and history rows still open the single file. An origin blob that is missing, binary, or larger than 1 MiB does not open as text.

### Fixed
- A stored GitHub token that cannot access the repository offers Reconfigure token. Pull and push stop instead of continuing with that token and showing Authentication failed (401) with only Debug with Cursor. The same action is on any later 401 or 403 failure toast.

### Changed
- Dependencies: `@types/node` 26.6.6, `@vscode/vsce` 4.1.0, and `minimatch` 11.0.4. Sync globs still call `minimatch(path, pattern)` with the same patterns.

## v2.2.5

### Changed
- Conflict panel lists files in a collapsible folder tree; Locale/Remoto on a folder applies to every conflict under that path, with per-file overrides still available

### Fixed
- Conflict panel keeps the file list scroll position when choosing Locale/Remoto or selecting another row (full webview refresh no longer jumps back to the top)

## v2.2.4

### Changed
- README and marketplace `description` in `package.json` describe current 2.2.x capabilities (review flow, deletions, chats, Italian UI)

### Fixed
- View-title refresh tooltip no longer shows the raw `%cursorSync.refreshSyncStatus.title%` key; `package.nls*.json` files are included in the VSIX again
- “Local-only files” preview (`status:preview` `localOnly`) now checks `origin/<branch>` (`git ls-tree`) and previous sync state in addition to the local clone worktree, so files already present on the remote are never listed as local-only when the clone `HEAD` is behind
- When `origin` is ahead, `stageDeletionsAndRebase` filters out keys already deleted on `origin/<branch>`, stages only remaining deleted paths in the clone instead of running a full `copyCursorToClone` (which rewrote `manifest.json` and modified files before rebase, causing rebase conflicts), and falls back cleanly to pull when the deletions cannot be rebased directly
- Sidebar “files tracked” count reflects the current enumerated local files on disk after hydration rather than a stale `sync-state.json` checksum count from an older sync

## v2.2.3

### Added
- Sync review (Pull / Sync Now) file rows open in the editor on click (local copy, or clone when the file is not on disk)
- Sync review tab summary chips filter the file list (update, delete, local-only, conflicts, kept deleted)
- On Windows, when a pull delete hits a locked path, Restart Manager registers every file under that path in batches of 500 (not the directory, and not junctions) and closes the processes that have them open, after checking the live process image. Cursor, VS Code, this extension host, and Windows session processes are left running. If only Cursor holds the folder, the dialog still offers retry or Reload Window

### Changed
- Remote-ahead notifications no longer offer Sync Now or Reset from the toast; use the sidebar review flow instead
- Sidebar view title keeps only the refresh control; overflow menu entries for reset, open clone, and Cursor folder were removed (still in the sidebar and Command Palette)
- Italian package strings for the view-title refresh tooltip (`package.nls.it.json`)
- Dev dependencies: `@types/node` 26.6.4, `@types/vscode` ^1.128.0, `@vscode/vsce` 4.0.0, `vitest` 5.0.3 (`@types/vscode` kept at the `engines.vscode` floor for vsce 4 packaging)

### Fixed
- On Windows, replacing a skill folder during pull clears its contents and writes the clone files back without removing the skill directory, so an open directory handle cannot leave the skill empty. A local-only skill whose empty directory cannot be removed is left in place and the pull continues
- Status preview file rows use the same colors as summary chips (modified, local-only, removed, incoming)
- Windows pull/skill folder deletes retry `EBUSY`/`EPERM` and can prompt for lock recovery instead of failing immediately
- VSIX remains installable on VS Code/Cursor `^1.128.0` (no raised engine minimum)
- Pull review “to delete” filter lists every `keysToDelete` path, not only the local-only subset
- Pull review “to update” lists the files the pull will write, and each file row shows the action (update, delete, keep, choose, or stays deleted)
- Sync history records every file the operation created, updated, or deleted, including files removed inside a replaced skill folder. Opening a history entry shows that action on each row
- Deleting a sync history entry updates the list as soon as the confirmation closes, instead of waiting for a full sidebar refresh
- A file that sits directly in `skills/` (such as `operations.json`) is synced as a file. Pull no longer scans it as a skill folder, which threw `ENOTDIR` and stopped after some skill folders had already been cleared. The skill-folder backup is recorded before that clear, so a later failure copies it back into the same directory
- Sync history shows localized failure labels (e.g. cancelled → Annullato) instead of raw English codes
- An empty skill folder is refilled from the clone before push or pull, so a vacant directory is not committed as a deletion of that skill. Removing the skill directory still records a real deletion. Skill-artifact merge no longer creates the destination folder when it copies no files

## v2.2.2

### Fixed
- Pull and Sync Now no longer restore skills, rules, or other synced files you deleted on this machine, and do not recreate an emptied sync folder when the clone has a new file inside it. The review tab lists them; the next push removes them from the repository. Reset to remote still mirrors the clone
- When origin is ahead, Sync Now commits local deletions in the clone and replays them onto origin before copying remote updates, then pushes. A pull that is cancelled rolls the clone back so those deletions are not left half-applied
- Sync lock can recover when stale (~10 minutes) so Push/Pull/scheduled sync are not blocked forever after an interrupted operation
- Sync Now force-clears a stuck in-memory latch and refreshes sidebar status when a concurrent sync is not actually running
- Reset Extension State cancels any in-flight sync, clears the latch, then wipes token and clone (no longer refuses while “sync in progress”)
- Sync Now does not steal the latch while Push/Pull abort scope is active
- An extension update is detected before the window reloads. Status, Sync Now, and push rebuild `extensions.json` from the installed extensions folder, which already has the new version while the running window still reports the previous one
- Extensions installed from the store stay an id and version and reinstall from the marketplace. Extensions installed from a local package (not on the store) are packed into `vsix/` and reinstalled from that file
- The sidebar shows a blurred overlay with a spinner and “Loading” until the first load finishes
- Clicking a sync history entry opens its file list in the file-list panel instead of the IDE quick pick
- Clicking a file in that panel opens it in the editor. If the local copy is missing, the clone copy opens instead
- Sidebar Push, Pull, and Reset stay in Actions. Open clone and Cursor folder are a separate Folders row

## v2.2.1

### Changed
- Sidebar title refresh button re-checks sync status (local vs clone and remote-ahead probe) instead of running Sync Now

### Fixed
- Windows push/pull copy no longer fails with `EPERM` on atomic rename when the destination file is briefly locked (retry + `copyFile` fallback)

## v2.2.0

### Added
- `cursorSync.excludeJsonKeys` omits top-level JSON keys from checksums, clone push, and pull merge (default `python.defaultInterpreterPath`) so machine-specific interpreter paths do not ping-pong `settings.json`

## v2.1.1

### Added
- Sync Now / Pull / Reset open an editor tab that lists incoming commits and files, local-only paths, and conflicts, with Proceed and Cancel instead of a single warning paragraph

### Changed
- Sync Now continues with a nested push after a successful pull when this machine still differs from the clone
- Closing or cancelling the review or conflict tab stops the in-flight sync the same way Stop Sync does (journal rollback)

### Fixed
- Sync Now, Push, Pull, and Reset stay disabled while the review or conflict tab is open, and re-enable when the tab is applied or closed

## v2.1.0

### Added
- Status-card warning phrases (**local changes**, remote updates, local-only files, diverged histories) are links: each opens a file-list editor panel with an immediate loading state, a Refresh button, and counts for changed, local-only, and missing-locally files so you can inspect before Sync Now, Pull, or Reset
- Sync tab **Not synced** state when local Cursor files (or an unpushed clone) are not in the repository

### Changed
- Remote-ahead, diverged, and local-drift warnings sit inside the existing status card and reuse the single Sync Now button (no extra banner or second button)
- Status bar no longer shows OK when the clone is ahead of origin or local files differ from the clone
- Extra clicks on the same status warning only reveal the open file-list panel

### Fixed
- Sidebar no longer claims **Synced** solely because a previous push/pull recorded sync state
- History delete icon is a filled trash SVG, spaced farther from the timestamp (`codicon-trash` has no glyph in the Cursor webview font)

## v2.0.1

### Added
- Persistent Sync-tab banner, status bar, and one toast per episode when origin is ahead or histories have diverged, with a 5-minute check independent of auto-sync
- Sync Now fast-forwards like git and keeps files that exist only on this machine; Pull and Reset to remote stay a full mirror, with a confirmation that names incoming commits and local-only files
- Sync Now opens an editor tab to choose Keep Local or Keep Remote for each conflicting file

### Fixed
- Push no longer passes `git push --ff-only` (that flag is only for merge/pull). Default `git push` already refuses non-fast-forward updates
- Push, pull, Sync Now, and the scheduler share one lock so they cannot run on the same clone at once
- Failed push/pull rolls back the file journal and resets the clone (previously only Stop Sync did)
- Turning `mcp.syncEnabled` off no longer deletes or pulls a remote `mcp.json`; chat collection in the clone is left in place when chat sync is off
- Chat sync fingerprint is stored only after a successful push, not after packaging
- Timed-out git processes are killed (including the Windows process tree)
- Creating a missing clone branch tracks `origin/<branch>` instead of resetting from the current HEAD
- Reset Extension State refuses while a sync is in progress so it cannot delete the clone mid-push
- After a successful `git push`, a later failure no longer `reset --hard` the clone behind origin
- Pull now stores the chat collection checksum in sync state so Sync Now / scheduler do not immediately push again
- Pull fails (and rolls back) if chat import throws; it no longer records success when decrypt/import fails
- Sync Now / scheduler report `not_configured` when `destination.repo` is missing instead of attempting a push
- `cursorSync.configured` requires both a PAT and `owner/name`
- Debug-with-Cursor prompt inspects clone/git modules, not the removed Gist backend
- Chat-only pull uses a dedicated confirm message; Sync Now history uses trigger `syncNow`
- Dead transcript Gist settings (`transcripts.enabled` / `maxFileSizeKB` / `importFallbackToCurrentWorkspace`) removed from contributes
- Reset Extension State also clears `chats.*` and `mcp.syncEnabled`
- Leftover conflict-panel CSS/JS and Gist destination badge styles removed from the sidebar webview

## v2.0.0

### Breaking
- Push/pull use a system-git clone under extension global storage (`sync-repo`), then copy into Cursor folders. GitHub Gist destination, Git Data API writes, one-shot Gist export/import (settings, chats, transcripts), Mirror, and Keep Local/Remote conflicts are removed
- Destination is repository-only (`cursorSync.destination.repo` / `branch` / `path`). Leftover `destination.type = gist` shows a connect-repository warning; Gist content is not migrated
- Fast-forward only: no merge, no force-push. Diverged clone → Push refused until **Reset to remote** or a manual git fix. Origin ahead → Pull first
- Pull replace is confirmed with a modal (file update/delete counts and skill folders). Scheduled sync never shows that modal: it skips pull and records history `"pull required"`
- Chat encryption setting is `cursorSync.chats.encrypt` (still reads leftover `chatGist.encrypt`; default true). PAT requires **`repo`** scope (or fine-grained Contents access). Git must be on PATH

### Added
- **Reset to remote** and **Open clone** (OS file manager). Stop Sync can `git reset --hard` the clone to the SHA captured before copy
- Skill-folder replace on pull uses an empty Keep Local set (full folder wipe/replace from the clone)

## v1.0.1

### Changed
- Default sync destination is now a classic GitHub repository instead of a private Gist (`cursorSync.destination.type` default `repo`)

## v1.0.0

### Added
- Sync tab history: delete a single entry (trash icon per row) or clear all entries via the control to the right of the History title; both actions require modal confirmation
