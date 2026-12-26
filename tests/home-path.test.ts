import { describe, expect, it } from "vitest";
import { isUsableHomePath } from "../src/home-path.js";

describe("isUsableHomePath win32", () => {
  it("accepts drive-absolute and UNC-with-share homes", () => {
    expect(isUsableHomePath("C:\\Users\\me", "win32")).toBe(true);
    expect(isUsableHomePath("C:/Users/me", "win32")).toBe(true);
    expect(isUsableHomePath("\\\\wsl.localhost\\share\\me", "win32")).toBe(true);
    expect(isUsableHomePath("//host/share/me", "win32")).toBe(true);
  });

  it("rejects mixed separators, server-only UNC, roots, and device prefixes", () => {
    expect(isUsableHomePath("//\\Users\\me", "win32")).toBe(false);
    expect(isUsableHomePath("\\\\evil", "win32")).toBe(false);
    expect(isUsableHomePath("//host", "win32")).toBe(false);
    expect(isUsableHomePath("\\\\host\\share", "win32")).toBe(false);
    expect(isUsableHomePath("C:\\", "win32")).toBe(false);
    expect(isUsableHomePath("C:Users", "win32")).toBe(false);
    expect(isUsableHomePath("\\Users\\me", "win32")).toBe(false);
    expect(isUsableHomePath("\\\\?\\C:\\Users\\me", "win32")).toBe(false);
  });

  it("rejects device spellings in forward-slash form and dot/blank segments", () => {
    // Separator style must not bypass the device-prefix refusal.
    expect(isUsableHomePath("//?/C:/Users/me", "win32")).toBe(false);
    expect(isUsableHomePath("//./C:/Users/me", "win32")).toBe(false);
    // Dot segments and normalize-to-root spellings are not homes.
    expect(isUsableHomePath("C:\\..", "win32")).toBe(false);
    expect(isUsableHomePath("C:\\Users\\.", "win32")).toBe(false);
    expect(isUsableHomePath("C:\\Users\\..\\..", "win32")).toBe(false);
    // Blank (whitespace-only) segments cannot round-trip on win32.
    expect(isUsableHomePath("C:\\ \\Users\\me", "win32")).toBe(false);
  });

  it("rejects trailing dot/space segments win32 strips or collapses", () => {
    // Win32 trims trailing dots/spaces per segment: `...` folds to an
    // empty segment, `me.`/`me ` fold to a different name, and `.. `
    // folds to a traversal segment — none can name a real home dir.
    expect(isUsableHomePath("C:\\Users\\...", "win32")).toBe(false);
    expect(isUsableHomePath("C:\\Users\\me.", "win32")).toBe(false);
    expect(isUsableHomePath("C:\\Users\\me ", "win32")).toBe(false);
    expect(isUsableHomePath("C:\\Users\\.. ", "win32")).toBe(false);
  });
});

describe("isUsableHomePath posix", () => {
  it("accepts absolute homes beyond the filesystem root", () => {
    expect(isUsableHomePath("/home/me", "linux")).toBe(true);
    expect(isUsableHomePath("/Users/me", "darwin")).toBe(true);
  });

  it("rejects the root itself and relative paths", () => {
    expect(isUsableHomePath("/", "linux")).toBe(false);
    expect(isUsableHomePath("home/me", "linux")).toBe(false);
    expect(isUsableHomePath("", "linux")).toBe(false);
    expect(isUsableHomePath(undefined, "linux")).toBe(false);
  });

  it("rejects dot segments and normalize-to-root spellings", () => {
    expect(isUsableHomePath("/a/../..", "linux")).toBe(false);
    expect(isUsableHomePath("/home/../home/me", "linux")).toBe(false);
    expect(isUsableHomePath("/home/./me", "darwin")).toBe(false);
    expect(isUsableHomePath("//", "linux")).toBe(false);
  });
});
