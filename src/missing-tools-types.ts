import type { SyncHostKind } from "./host-kind.js";

export type MissingToolKind = "hook" | "mcp";

/** One hook or stdio MCP server skipped during machine adaptation on pull. */
export type MissingToolItem = {
  kind: MissingToolKind;
  syncKey: string;
  entryId: string;
  canonicalCommand: string;
  localizedCommand: string;
  missingTarget: string;
  reason: string;
};

export type MissingToolsDestination = {
  owner: string;
  repo: string;
  branch: string;
};

export type MissingToolsReport = {
  updatedAt: string;
  hostKind: SyncHostKind;
  platform: NodeJS.Platform;
  arch: string;
  userHome: string;
  ideName: string;
  /** When set, report was produced for this destination only. */
  destinationOwner?: string;
  destinationRepo?: string;
  destinationBranch?: string;
  items: MissingToolItem[];
};