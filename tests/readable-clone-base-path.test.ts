import { afterEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

vi.mock("vscode", () => import("./__mocks__/vscode.js"));

import { resolveReadableCloneBasePath } from "../src/sync-clone.js";
import { __setAppName, env } from "./__mocks__/vscode.js";

describe("resolveReadableCloneBasePath", () => {
  const previousAppName = env.appName;
  let tmp: string | undefined;

  afterEach(async () => {
    __setAppName(previousAppName);
    if (tmp) {
      await fs.rm(tmp, { recursive: true, force: true });
      tmp = undefined;
    }
  });

  async function cloneWith(folders: string[]): Promise<string> {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "ide-sync-readable-base-"));
    for (const folder of folders) {
      await fs.mkdir(path.join(tmp, folder), { recursive: true });
      await fs.writeFile(
        path.join(tmp, folder, "manifest.json"),
        JSON.stringify({ schemaVersion: 1, host: "cursor", files: {} })
      );
    }
    return tmp;
  }

  it("keeps the canonical folder when its manifest is on disk", async () => {
    __setAppName("Cursor");
    const clonePath = await cloneWith(["ide-sync", "cursor-sync"]);
    expect(await resolveReadableCloneBasePath(clonePath, "ide-sync")).toBe(
      "ide-sync"
    );
  });

  it("reads the live host folder when ide-sync has not been promoted yet", async () => {
    __setAppName("Cursor");
    const clonePath = await cloneWith(["cursor-sync", "sync-data"]);
    expect(await resolveReadableCloneBasePath(clonePath, "ide-sync")).toBe(
      "cursor-sync"
    );
  });

  it("falls back to another leftover folder when the host folder is absent", async () => {
    __setAppName("Cursor");
    const clonePath = await cloneWith(["sync-data"]);
    expect(await resolveReadableCloneBasePath(clonePath, "ide-sync")).toBe(
      "sync-data"
    );
  });
});
