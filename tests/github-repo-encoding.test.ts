import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("vscode", () => import("./__mocks__/vscode.js"));

const githubRequestMock = vi.hoisted(() =>
  vi.fn().mockResolvedValue({ ok: true, data: { object: { sha: "abc" } } })
);
vi.mock("../src/remote/github-api.js", () => ({
  githubRequest: githubRequestMock,
}));

import { GitHubRepoClient } from "../src/github-repo.js";

describe("GitHubRepoClient path encoding", () => {
  beforeEach(() => {
    githubRequestMock.mockClear();
    githubRequestMock.mockResolvedValue({ ok: true, data: { object: { sha: "abc" } } });
  });

  it("percent-encodes owner and repo segments", async () => {
    const client = new GitHubRepoClient("pat", "ac me", "my repo");
    await client.validateAccess();
    expect(githubRequestMock.mock.calls[0]?.[1]).toBe("/repos/ac%20me/my%20repo");
  });

  it("encodes branch segments but keeps slashes structural", async () => {
    const client = new GitHubRepoClient("pat", "acme", "backup");
    await client.getBranchSha("feature/foo bar#1");
    expect(githubRequestMock.mock.calls[0]?.[1]).toBe(
      "/repos/acme/backup/git/ref/heads/feature/foo%20bar%231"
    );
  });

  it("double-encodes dot segments in branch names (fetch collapses %2E)", async () => {
    const client = new GitHubRepoClient("pat", "acme", "backup");
    await client.getBranchSha("../tags/v1");
    expect(githubRequestMock.mock.calls[0]?.[1]).toBe(
      "/repos/acme/backup/git/ref/heads/%252E%252E/tags/v1"
    );
    await client.getBranchSha("heads/./x");
    expect(githubRequestMock.mock.calls[1]?.[1]).toBe(
      "/repos/acme/backup/git/ref/heads/heads/%252E/x"
    );
  });

  it("keeps %252E intact through WHATWG URL parsing", async () => {
    const client = new GitHubRepoClient("pat", "acme", "backup");
    await client.getBranchSha("../tags/v1");
    const rawPath = String(githubRequestMock.mock.calls[0]?.[1]);
    const url = new URL(`https://api.github.com${rawPath}`);
    expect(url.pathname).toContain("%252E%252E");
    expect(url.pathname).not.toContain("/git/ref/tags/");
  });

  it("percent-encodes dot segments in deleteBranch", async () => {
    const client = new GitHubRepoClient("pat", "acme", "backup");
    await client.deleteBranch("../tags/v1");
    expect(githubRequestMock.mock.calls[0]?.[1]).toBe(
      "/repos/acme/backup/git/refs/heads/%252E%252E/tags/v1"
    );
  });

  it("percent-encodes dot-segment owner and repo names", async () => {
    const byOwner = new GitHubRepoClient("pat", "..", "backup");
    await byOwner.validateAccess();
    expect(githubRequestMock.mock.calls[0]?.[1]).toBe("/repos/%252E%252E/backup");
    const byRepo = new GitHubRepoClient("pat", "acme", "..");
    await byRepo.validateAccess();
    expect(githubRequestMock.mock.calls[1]?.[1]).toBe("/repos/acme/%252E%252E");
  });

  it("encodes literal percent-dot, backslash and question-mark segments", async () => {
    const client = new GitHubRepoClient("pat", "acme", "backup");
    await client.getBranchSha("%2e%2e");
    expect(githubRequestMock.mock.calls[0]?.[1]).toBe(
      "/repos/acme/backup/git/ref/heads/%252e%252e"
    );
    await client.getBranchSha("a\\..\\b");
    expect(githubRequestMock.mock.calls[1]?.[1]).toBe(
      "/repos/acme/backup/git/ref/heads/a%5C..%5Cb"
    );
    await client.getBranchSha("feat?x=1");
    expect(githubRequestMock.mock.calls[2]?.[1]).toBe(
      "/repos/acme/backup/git/ref/heads/feat%3Fx%3D1"
    );
    const byOwner = new GitHubRepoClient("pat", "%2e%2e", "backup");
    await byOwner.validateAccess();
    expect(githubRequestMock.mock.calls[3]?.[1]).toBe("/repos/%252e%252e/backup");
  });

  it("encodes the delete-branch path the same way", async () => {
    const client = new GitHubRepoClient("pat", "acme", "backup");
    await client.deleteBranch("release candidate/2026.1 x");
    expect(githubRequestMock.mock.calls[0]?.[1]).toBe(
      "/repos/acme/backup/git/refs/heads/release%20candidate/2026.1%20x"
    );
  });
});
