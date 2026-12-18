import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("vscode", () => import("./__mocks__/vscode.js"));

import { GitHubRepoClient } from "../src/github-repo.js";

const fetchMock = vi.fn();

function fakeResponse(json: unknown): Response {
  return new Response(JSON.stringify(json), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

describe("GitHubRepoClient wire URLs (real githubRequest, stubbed fetch)", () => {
  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("keeps %252E dot segments intact through URL parsing", async () => {
    fetchMock.mockResolvedValue(fakeResponse({ object: { sha: "abc" } }));
    const client = new GitHubRepoClient("pat", "acme", "backup");
    await client.getBranchSha("../tags/v1");
    const url = String(fetchMock.mock.calls[0]?.[0]);
    expect(url).toContain("%252E%252E");
    const parsed = new URL(url);
    expect(parsed.pathname).toContain("%252E%252E");
    expect(parsed.pathname).not.toContain("/git/ref/tags/");
  });

  it("keeps dot segments encoded for validateAccess and deleteBranch", async () => {
    fetchMock.mockResolvedValue(fakeResponse({}));
    const byOwner = new GitHubRepoClient("pat", "..", "backup");
    await byOwner.validateAccess();
    const validatePath = new URL(String(fetchMock.mock.calls[0]?.[0])).pathname;
    expect(validatePath).toBe("/repos/%252E%252E/backup");
    expect(validatePath).not.toContain("/repos/../");

    fetchMock.mockClear();
    fetchMock.mockResolvedValue(new Response(null, { status: 204 }));
    const client = new GitHubRepoClient("pat", "acme", "..");
    await client.deleteBranch("../tags/v1");
    const deletePath = new URL(String(fetchMock.mock.calls[0]?.[0])).pathname;
    expect(deletePath).toBe("/repos/acme/%252E%252E/git/refs/heads/%252E%252E/tags/v1");
    expect(deletePath).not.toContain("/git/refs/tags/");
  });

  it("encodes the owner in the orgs create-repository path", async () => {
    fetchMock
      .mockResolvedValueOnce(fakeResponse({ login: "someorg" }))
      .mockResolvedValueOnce(fakeResponse({ full_name: "x/y" }));
    const client = new GitHubRepoClient("pat", "..", "backup");
    await client.createRepository({ isPrivate: true });
    const secondUrl = String(fetchMock.mock.calls[1]?.[0]);
    expect(secondUrl).toBe("https://api.github.com/orgs/%252E%252E/repos");
    const firstInit = fetchMock.mock.calls[0]?.[1] as RequestInit;
    const secondInit = fetchMock.mock.calls[1]?.[1] as RequestInit;
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe("https://api.github.com/user");
    expect(firstInit.method ?? "GET").toBe("GET");
    expect(secondInit.method).toBe("POST");
    const body = JSON.parse(String(secondInit.body)) as {
      name?: string;
      private?: boolean;
    };
    expect(body.name).toBe("backup");
    expect(body.private).toBe(true);
  });
});
