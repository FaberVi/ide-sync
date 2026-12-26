import { Buffer } from "node:buffer";
import { describe, expect, it } from "vitest";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

describe("README repo layout", () => {
  it("documents the canonical ide-sync folder on every host branch", async () => {
    const readme = await fs.readFile(
      path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "README.md"),
      "utf8"
    );
    const buf: Buffer = Buffer.from(readme, "utf8");
    expect(buf.length).toBeGreaterThan(0);

    // One folder per branch, same name everywhere since the uniform layout.
    expect(readme).toContain("`ide-sync`");
    expect(readme).toContain("`grok-build`");
    expect(readme).toContain("`devin`");
    expect(readme).toContain("`antigravity`");
    expect(readme).toContain("grokbuild-user/");
    expect(readme).toContain("dot-grokbuild/");

    // Stale per-host default folders must not come back as instructions.
    expect(readme).not.toContain("Grok Build defaults to `cursor-sync`");
    expect(readme).not.toContain("Devin defaults to `devin-sync`");
    expect(readme).not.toContain("Antigravity IDE defaults to `antigravity-sync`");
    expect(readme).not.toContain("| `ideSync.destination.path` | `cursor-sync` |");
    expect(readme).not.toContain("| `cursor-sync` |");
    expect(readme).not.toContain("| `devin-sync` |");
    expect(readme).not.toContain("| `antigravity-sync` |");

    // The advertised current version must match the package version.
    const pkg = JSON.parse(
      await fs.readFile(
        path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "package.json"),
        "utf8"
      )
    ) as { version: string };
    expect(readme).toContain(`Current version: **${pkg.version}**`);

    // The saved destination.path is read once for legacy promotion and
    // then ignored (the path always resolves to ide-sync): the stale
    // "stays the folder already saved" claim must not come back.
    expect(readme).not.toContain("stays the folder already saved");

    // Every concrete VSIX file name in the install instructions must be
    // the current package version.
    const vsixLiterals = [...readme.matchAll(/ide-sync-(\d+\.\d+\.\d+)\.vsix/g)];
    expect(vsixLiterals.length).toBeGreaterThan(0);
    for (const [, literalVersion] of vsixLiterals) {
      expect(literalVersion).toBe(pkg.version);
    }

    // Positive anchors: the destination-path resolution rule, the
    // XDG-honoring Linux paths, and the loose-files canonical rule
    // must stay documented (negative assertions alone let the docs
    // silently drop these behaviors).
    expect(readme).toContain(
      "`ideSync.destination.path` always resolves to `ide-sync`"
    );
    expect(readme).toContain("$XDG_CONFIG_HOME");
    expect(readme).toContain("a store holding only loose files");

    // No bare version literal may disagree with package.json (caret
    // ranges like engines `^1.128.0` are floors, not this package).
    for (const match of readme.matchAll(/(\^?)(\d+\.\d+\.\d+)(?![\d.])/g)) {
      if (match[1] === "^") {
        continue;
      }
      expect(match[2]).toBe(pkg.version);
    }

    // Every host table row must pair its branch with the canonical
    // folder in the Repo folder COLUMN (same row is not enough: the
    // pairing must be cell-exact, `ide-sync` in its own cell).
    for (const branch of ["grok-build", "devin", "antigravity"]) {
      const row = readme
        .split("\n")
        .find(
          (line) =>
            line.trimStart().startsWith("|") && line.includes(`\`${branch}\``)
        );
      expect(row, `README table row for ${branch}`).toBeDefined();
      const cells = row!.split("|").map((c) => c.trim());
      expect(
        cells,
        `README row for ${branch} must carry \`ide-sync\` in its own cell`
      ).toContain("`ide-sync`");
    }
  });
});
