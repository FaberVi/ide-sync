export interface SyncFileEntry {
  absolutePath: string;
  relativeSyncKey: string;
}

export interface ManifestFileEntry {
  checksum: string;
  sizeBytes: number;
  encoding?: "base64";
}

export interface Manifest {
  schemaVersion: 1;
  syncProfileName: string;
  createdAt: string;
  sourceMachineId: string;
  sourceOS: "win32" | "darwin" | "linux";
  /** Absent on backups written before IDE Sync. Those folders belong to Grok Build. */
  host?: "cursor" | "grokbuild" | "devin" | "antigravity";
  files: Record<string, ManifestFileEntry>;
}

export type SyncDestinationType = "repo";

export interface SyncDestination {
  type: SyncDestinationType;
  owner: string;
  repo: string;
  branch?: string;
  basePath?: string;
}

export interface SyncState {
  lastSyncTimestamp: string;
  lastSyncDirection: "push" | "pull";
  destination?: SyncDestination;
  localChecksums: Record<string, string>;
  remoteChecksums: Record<string, string>;
  /**
   * True only after a successful push or pull copy into Cursor folders.
   * Not set by Connect / discover.
   */
  completedFileSync?: boolean;
  /** owner/repo@branch:path of the last clone used for a completed copy. */
  cloneIdentity?: string;
  /**
   * Synced keys removed on this machine that must not be restored from the clone
   * until a push drops them from the repository.
   */
  pendingDeletions?: string[];
  /** `owner/repo` after main was moved onto the host branch. Absent until then. */
  mainBranchMigratedFor?: string;
}

export interface PackagedFile {
  content: string;
  checksum: string;
  sizeBytes: number;
  encoding?: "base64";
}

export type ApiResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: ApiError };

export interface ApiError {
  category: FailureCategory;
  message: string;
  statusCode?: number;
  retryAfter?: number;
}

export type FailureCategory =
  | "AUTH_FAILED"
  | "FORBIDDEN"
  | "RATE_LIMITED"
  | "NETWORK_ERROR"
  | "CONFLICT"
  | "FILE_SYSTEM_ERROR"
  | "CANCELLED"
  | "REPO_CREATE_DECLINED"
  | "UNKNOWN";

export interface GistFile {
  content: string;
  filename?: string;
  truncated?: boolean;
  raw_url?: string;
}

export interface GistResponse {
  id: string;
  html_url: string;
  description: string;
  files: Record<string, GistFile>;
  created_at: string;
  updated_at: string;
}

export type ConflictKind = "bothModified" | "deletedRemote" | "deletedLocal";

export interface ConflictEntry {
  relativeSyncKey: string;
  localChecksum: string;
  remoteChecksum: string;
  baseChecksum: string;
  kind: ConflictKind;
}

export type ConflictResolution = "keepLocal" | "keepRemote" | "skip";

export interface ResolvedConflict {
  relativeSyncKey: string;
  resolution: ConflictResolution;
}

/** Categories a Push published, stored on the history row and translated in the sidebar. */
export const PUSH_GOAL_IDS = [
  "settings",
  "keybindings",
  "snippets",
  "extensions",
  "vsix",
  "hooks",
  "skills",
  "agents",
  "rules",
  "mcp",
  "agentsMd",
  "geminiMd",
  "dotAgents",
  "config",
] as const;

export type PushGoalId = (typeof PUSH_GOAL_IDS)[number];

export type SyncHistoryAction = "created" | "updated" | "deleted";

export interface SyncHistoryOperation {
  syncKey: string;
  action: SyncHistoryAction;
}

export interface SyncHistoryEntry {
  timestamp: string;
  direction: "push" | "pull";
  trigger: "manual" | "scheduled" | "syncNow";
  /**
   * On a Push recorded with `host`, the files that Push wrote
   * (`writtenKeys`). Pulls and older entries store the operation count.
   */
  fileCount: number;
  /**
   * Total tracked sync files in the remote/manifest after (or for) this op.
   * Absent on older history entries.
   */
  totalFileCount?: number;
  success: boolean;
  error?: string;
  /** Set when the run was cancelled/aborted rather than failed. */
  outcome?: "cancelled";
  /** Sync keys involved in this operation (absent on older history entries). */
  files?: string[];
  /**
   * What this operation did to each file. Absent on older history entries,
   * which only have `files`.
   */
  operations?: SyncHistoryOperation[];
  /** Host that ran the Push. Absent on pulls and on entries written before 3.2.0. */
  host?: "cursor" | "grokbuild" | "devin" | "antigravity";
  /** User-facing host name captured when the Push completed. */
  hostLabel?: string;
  /** Categories present in the files that Push wrote. */
  goals?: PushGoalId[];
}
