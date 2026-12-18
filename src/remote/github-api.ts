import type { ApiResult, FailureCategory } from "../types.js";
import { clampRetryAfterSeconds } from "../retry.js";
import { cancelledApiError, getSyncAbortSignal, isAbortError } from "../sync-abort.js";

export const GITHUB_API = "https://api.github.com";
export const USER_AGENT = "cursor-sync-extension";

export async function githubRequest<T>(
  method: string,
  endpoint: string,
  pat: string | undefined,
  body?: unknown,
  transform?: (data: unknown) => T
): Promise<ApiResult<T>> {
  const url = endpoint.startsWith("http") ? endpoint : `${GITHUB_API}${endpoint}`;
  const headers: Record<string, string> = {
    Accept: "application/vnd.github.v3+json",
    "User-Agent": USER_AGENT,
  };

  if (pat) {
    headers.Authorization = `token ${pat}`;
  }
  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
  }

  let response: Response;
  try {
    const signal = getSyncAbortSignal();
    if (signal?.aborted) {
      return { ok: false, error: cancelledApiError };
    }
    response = await fetch(url, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal,
    });
  } catch (err) {
    if (isAbortError(err) || getSyncAbortSignal()?.aborted) {
      return { ok: false, error: cancelledApiError };
    }
    return {
      ok: false,
      error: {
        category: "NETWORK_ERROR",
        message: err instanceof Error ? err.message : "Network request failed",
      },
    };
  }

  const retryAfterHeader = response.headers.get("Retry-After");

  if (response.status === 429) {
    return {
      ok: false,
      error: {
        category: "RATE_LIMITED",
        message: "GitHub API rate limit exceeded",
        statusCode: 429,
        retryAfter: clampRetryAfterSeconds(
          retryAfterHeader ? parseInt(retryAfterHeader, 10) : 60
        ) ?? 60,
      },
    };
  }

  if (response.status === 401 || response.status === 403) {
    // GitHub also returns 403 for rate limiting and for valid-but-
    // unauthorized tokens (SSO/org enforcement, forbidden resources).
    // Only 401 proves bad credentials. A 403 is RATE_LIMITED only with
    // rate-limit evidence (headers or body wording); otherwise it is
    // FORBIDDEN — never deletable as a dead credential.
    let bodyMessage = "";
    try {
      const errorBody = (await response.json()) as { message?: string };
      bodyMessage = typeof errorBody?.message === "string" ? errorBody.message : "";
    } catch {
      // Body unreadable: fall back to headers/status only.
    }
    const rateLimited =
      response.status === 403 &&
      ((retryAfterHeader !== null ||
        response.headers.get("x-ratelimit-remaining") === "0") &&
        /rate limit|secondary rate|abuse detection/i.test(bodyMessage) ||
        /rate limit|secondary rate/i.test(bodyMessage));
    if (response.status === 403 && rateLimited) {
      return {
        ok: false,
        error: {
          category: "RATE_LIMITED",
          message: bodyMessage || "GitHub API rate limit exceeded",
          statusCode: 403,
          retryAfter: clampRetryAfterSeconds(
            retryAfterHeader ? parseInt(retryAfterHeader, 10) : 60
          ) ?? 60,
        },
      };
    }
    if (response.status === 403) {
      return {
        ok: false,
        error: {
          category: "FORBIDDEN",
          message: bodyMessage || "Forbidden (403)",
          statusCode: 403,
        },
      };
    }
    return {
      ok: false,
      error: {
        category: "AUTH_FAILED",
        message: bodyMessage || `Authentication failed (${response.status})`,
        statusCode: response.status,
      },
    };
  }

  if (response.status >= 500) {
    return {
      ok: false,
      error: {
        category: "NETWORK_ERROR",
        message: `Server error (${response.status})`,
        statusCode: response.status,
      },
    };
  }

  if (response.status === 404) {
    let message = `Not found (${response.status})`;
    try {
      const errorBody = (await response.json()) as { message?: string };
      if (errorBody.message) {
        message = errorBody.message;
      }
    } catch {
      // ignore
    }
    return {
      ok: false,
      error: {
        category: "UNKNOWN",
        message,
        statusCode: 404,
      },
    };
  }

  if (!response.ok) {
    let errorMessage = `GitHub API error (${response.status})`;
    try {
      const errorBody = (await response.json()) as {
        message?: string;
        errors?: Array<{ message?: string }>;
      };
      if (errorBody.message) {
        errorMessage = errorBody.message;
      }
      if (errorBody.errors?.length) {
        const details = errorBody.errors
          .map((e) => e.message)
          .filter(Boolean)
          .join("; ");
        if (details) {
          errorMessage = `${errorMessage} (${details})`;
        }
      }
    } catch {
      // ignore
    }
    return {
      ok: false,
      error: {
        category: "UNKNOWN" as FailureCategory,
        message: errorMessage,
        statusCode: response.status,
      },
    };
  }

  if (response.status === 204) {
    return { ok: true, data: (transform ? transform(undefined) : undefined) as T };
  }

  try {
    const data = await response.json();
    const result = transform ? transform(data) : (data as T);
    return { ok: true, data: result };
  } catch {
    return {
      ok: false,
      error: {
        category: "UNKNOWN",
        message: "Failed to parse response JSON",
      },
    };
  }
}
