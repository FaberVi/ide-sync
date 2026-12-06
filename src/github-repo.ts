import { REPO_SETTINGS_BACKUP_DESCRIPTION } from "./extension-branding.js";
import { githubRequest } from "./remote/github-api.js";
import type { ApiResult } from "./types.js";

interface RepoResponse {
  full_name: string;
  html_url: string;
  default_branch: string;
}

export class GitHubRepoClient {
  constructor(
    private pat: string,
    private owner: string,
    private repo: string
  ) {}

  getIdentity(): string {
    return `${this.owner}/${this.repo}`;
  }

  getOwner(): string {
    return this.owner;
  }

  getRepo(): string {
    return this.repo;
  }

  async validateAccess(): Promise<ApiResult<boolean>> {
    const result = await githubRequest<RepoResponse>(
      "GET",
      `/repos/${this.owner}/${this.repo}`,
      this.pat
    );
    if (!result.ok) {
      return result;
    }
    return { ok: true, data: true };
  }

  async getAuthenticatedLogin(): Promise<ApiResult<string>> {
    const result = await githubRequest<{ login: string }>("GET", "/user", this.pat);
    if (!result.ok) {
      return result;
    }
    return { ok: true, data: result.data.login };
  }

  async createRepository(options?: {
    isPrivate?: boolean;
    description?: string;
    autoInit?: boolean;
  }): Promise<ApiResult<RepoResponse>> {
    const loginResult = await this.getAuthenticatedLogin();
    if (!loginResult.ok) {
      return loginResult;
    }

    const body = {
      name: this.repo,
      private: options?.isPrivate ?? true,
      description: options?.description ?? REPO_SETTINGS_BACKUP_DESCRIPTION,
      auto_init: options?.autoInit ?? true,
    };

    const login = loginResult.data;
    if (login.toLowerCase() === this.owner.toLowerCase()) {
      return githubRequest<RepoResponse>("POST", "/user/repos", this.pat, body);
    }

    return githubRequest<RepoResponse>(
      "POST",
      `/orgs/${this.owner}/repos`,
      this.pat,
      body
    );
  }

  async getRepository(): Promise<ApiResult<RepoResponse>> {
    return githubRequest<RepoResponse>(
      "GET",
      `/repos/${this.owner}/${this.repo}`,
      this.pat
    );
  }

  async getBranchSha(branch: string): Promise<ApiResult<string | undefined>> {
    const result = await githubRequest<{ object?: { sha?: string } }>(
      "GET",
      `/repos/${this.owner}/${this.repo}/git/ref/heads/${branch}`,
      this.pat
    );
    if (!result.ok) {
      if (result.error.statusCode === 404) {
        return { ok: true, data: undefined };
      }
      return result;
    }
    return { ok: true, data: result.data.object?.sha };
  }

  async createBranch(branch: string, sha: string): Promise<ApiResult<boolean>> {
    const created = await githubRequest<unknown>(
      "POST",
      `/repos/${this.owner}/${this.repo}/git/refs`,
      this.pat,
      { ref: `refs/heads/${branch}`, sha }
    );
    if (!created.ok) {
      return created;
    }
    return { ok: true, data: true };
  }

  async createEmptyBranch(branch: string, login: string): Promise<ApiResult<string>> {
    const identity = githubCommitIdentity(login);
    const person = {
      name: identity.name,
      email: identity.email,
      date: new Date().toISOString(),
    };
    const tree = await githubRequest<{ sha: string }>(
      "POST",
      `/repos/${this.owner}/${this.repo}/git/trees`,
      this.pat,
      placeholderTreeBody()
    );
    if (!tree.ok) {
      return tree;
    }
    const commit = await githubRequest<{ sha: string }>(
      "POST",
      `/repos/${this.owner}/${this.repo}/git/commits`,
      this.pat,
      {
        message: "Start empty IDE Sync branch",
        tree: tree.data.sha,
        parents: [],
        author: person,
        committer: person,
      }
    );
    if (!commit.ok) {
      return commit;
    }
    const ref = await this.createBranch(branch, commit.data.sha);
    if (!ref.ok) {
      return ref;
    }
    return { ok: true, data: commit.data.sha };
  }

  async setDefaultBranch(branch: string): Promise<ApiResult<string>> {
    const result = await githubRequest<RepoResponse>(
      "PATCH",
      `/repos/${this.owner}/${this.repo}`,
      this.pat,
      { default_branch: branch }
    );
    if (!result.ok) {
      return result;
    }
    return { ok: true, data: result.data.default_branch };
  }

  async deleteBranch(branch: string): Promise<ApiResult<boolean>> {
    const result = await githubRequest<undefined>(
      "DELETE",
      `/repos/${this.owner}/${this.repo}/git/refs/heads/${branch}`,
      this.pat
    );
    if (!result.ok) {
      return result;
    }
    return { ok: true, data: true };
  }
}

export function collectRepoFullNames(
  pages: ReadonlyArray<ReadonlyArray<{ full_name?: string }>>
): string[] {
  const names = new Set<string>();
  for (const page of pages) {
    for (const repo of page) {
      if (repo.full_name) {
        names.add(repo.full_name);
      }
    }
  }
  return [...names].sort((a, b) => a.localeCompare(b));
}

/** Repos the token can see. Pages stop at a short page. Caps at 10 pages. */
export async function listUserRepos(pat: string): Promise<ApiResult<string[]>> {
  const pages: Array<Array<{ full_name?: string }>> = [];
  for (let page = 1; page <= 10; page++) {
    const result = await githubRequest<Array<{ full_name?: string }>>(
      "GET",
      `/user/repos?per_page=100&page=${page}&sort=full_name`,
      pat
    );
    if (!result.ok) {
      return result;
    }
    pages.push(result.data);
    if (result.data.length < 100) {
      break;
    }
  }
  return { ok: true, data: collectRepoFullNames(pages) };
}

/**
 * GitHub rejects `tree: []` ("Invalid tree info") and rejects deleting the
 * only file with `sha: null` ("Not Found"). One root file keeps the other
 * IDE's synced folders off this branch.
 */
const EMPTY_BRANCH_PLACEHOLDER = ".gitkeep";

export function placeholderTreeBody(): {
  tree: Array<{ path: string; mode: string; type: string; content: string }>;
} {
  return {
    tree: [
      {
        path: EMPTY_BRANCH_PLACEHOLDER,
        mode: "100644",
        type: "blob",
        content: "\n",
      },
    ],
  };
}

export function githubCommitIdentity(login: string): { name: string; email: string } {
  return {
    name: login,
    email: `${login}@users.noreply.github.com`,
  };
}
