import type { DesktopPluginOperationContext } from "@bitsentry/plugin-sdk";
import {
  DEFAULT_HTTP_TIMEOUT_MS,
  fetchJson,
  formatRedactedHttpError,
  parseJsonSafely,
} from "@bitsentry/plugin-sdk/http";
import {
  isPlainRecord,
  readOptionalString,
} from "@bitsentry/plugin-sdk/parsers";

import {
  buildGitHubUrl,
  parseNextLinkUrl,
  resolveGitHubApiBase,
} from "./github-validation.js";

const GITHUB_API_VERSION = "2022-11-28";
const GITHUB_USER_AGENT = "bitsentry-superterminal-plugin";
const MAX_ERROR_BODY_CHARS = 240;
const MAX_COLLECTION_PAGES = 100;
const UNIX_SECONDS_PATTERN = /^\d+$/;

class GitHubApiError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "GitHubApiError";
    this.status = status;
  }
}

function isGitHubNotFoundError(error: unknown): boolean {
  return error instanceof GitHubApiError && error.status === 404;
}

export type GitHubRequestOptions = {
  method?: string;
  body?: unknown;
  maxRetries?: number;
  baseBackoffMs?: number;
  maxBackoffMs?: number;
};

export type GitHubJsonResponse = {
  status: number;
  headers: Headers;
  data: unknown;
};

function resolveAuthApiBase(auth: Record<string, unknown>): string {
  const rawBase =
    readOptionalString(auth.apiBase) ?? readOptionalString(auth.baseUrl);
  return resolveGitHubApiBase(rawBase);
}

function buildGitHubHeaders(accessToken: string | undefined): Headers {
  const headers = new Headers({
    Accept: "application/vnd.github+json",
    "User-Agent": GITHUB_USER_AGENT,
    "X-GitHub-Api-Version": GITHUB_API_VERSION,
  });
  if (accessToken !== undefined) {
    headers.set("Authorization", `Bearer ${accessToken}`);
  }
  return headers;
}

function extractGitHubErrorDetail(
  status: number,
  bodyText: string,
  secrets: readonly string[],
): string {
  let detailSource = bodyText;
  const parsed = parseJsonSafely(bodyText, "GitHub API error response");
  if (parsed.ok && isPlainRecord(parsed.value)) {
    const jsonMessage = readOptionalString(parsed.value.message);
    if (jsonMessage !== undefined) {
      detailSource = jsonMessage;
    }
  }

  const formatted = formatRedactedHttpError(status, detailSource, {
    maxBodyChars: MAX_ERROR_BODY_CHARS,
    secrets,
  });
  const prefix = `HTTP ${String(status)}`;
  if (formatted.startsWith(`${prefix}: `)) {
    return formatted.slice(prefix.length + 2);
  }
  if (formatted === prefix) {
    return "Unknown GitHub API error";
  }
  return formatted;
}

function formatResetSuffix(headers: Headers | undefined): string {
  const resetRaw = headers?.get("x-ratelimit-reset")?.trim() ?? "";
  if (!UNIX_SECONDS_PATTERN.test(resetRaw)) {
    return "";
  }
  const resetMs = Number.parseInt(resetRaw, 10) * 1000;
  if (!Number.isFinite(resetMs)) {
    return "";
  }
  return ` Resets at ${new Date(resetMs).toISOString()}.`;
}

function formatForbiddenError(
  detail: string,
  headers: Headers | undefined,
): string {
  const retryAfter = headers?.get("retry-after")?.trim() ?? "";
  const remaining = headers?.get("x-ratelimit-remaining")?.trim() ?? "";
  const lower = detail.toLowerCase();

  if (
    retryAfter.length > 0 ||
    lower.includes("secondary rate limit") ||
    lower.includes("abuse detection")
  ) {
    const suffix = retryAfter.length > 0 ? ` (Retry-After: ${retryAfter})` : "";
    return `GitHub API 403 (secondary rate limit): ${detail}${suffix}`;
  }

  if (remaining === "0" || lower.includes("rate limit exceeded")) {
    return `GitHub API 403 (rate limit exceeded): ${detail}${formatResetSuffix(headers)}`;
  }

  return `GitHub API 403 (permission denied): ${detail}`;
}

function formatGitHubHttpError(
  status: number,
  bodyText: string,
  headers: Headers | undefined,
  secrets: readonly string[],
): string {
  const detail = extractGitHubErrorDetail(status, bodyText, secrets);

  if (status === 403) {
    return formatForbiddenError(detail, headers);
  }

  if (status === 429) {
    const retryAfter = headers?.get("retry-after")?.trim() ?? "";
    const suffix = retryAfter.length > 0 ? ` (Retry-After: ${retryAfter})` : "";
    return `GitHub API 429 (rate limit exceeded): ${detail}${suffix}`;
  }

  return `GitHub API ${String(status)}: ${detail}`;
}

async function requestGitHubUrl(
  auth: Record<string, unknown>,
  url: string,
  options: GitHubRequestOptions = {},
  operation?: DesktopPluginOperationContext,
): Promise<GitHubJsonResponse> {
  const accessToken = readOptionalString(auth.accessToken);
  const secrets = accessToken === undefined ? [] : [accessToken];
  const method = (options.method ?? "GET").toUpperCase();

  const result = await fetchJson(url, {
    method,
    headers: buildGitHubHeaders(accessToken),
    jsonBody: options.body,
    operation,
    timeoutMs: DEFAULT_HTTP_TIMEOUT_MS,
    maxRetries: options.maxRetries,
    baseBackoffMs: options.baseBackoffMs,
    maxBackoffMs: options.maxBackoffMs,
    secrets,
    label: "GitHub API response",
  });

  if (!result.ok) {
    if (result.status >= 200 && result.status < 300) {
      throw new GitHubApiError(result.status, result.error);
    }

    if (result.status > 0) {
      const message = formatGitHubHttpError(
        result.status,
        result.bodyText ?? "",
        result.headers,
        secrets,
      );
      throw new GitHubApiError(result.status, message);
    }

    throw new Error(result.error);
  }

  return {
    status: result.status,
    headers: result.headers,
    data: result.data,
  };
}

export async function requestGitHubJson(
  auth: Record<string, unknown>,
  pathname: string,
  params: Record<string, string | undefined> = {},
  options: GitHubRequestOptions = {},
  operation?: DesktopPluginOperationContext,
): Promise<GitHubJsonResponse> {
  const apiBase = resolveAuthApiBase(auth);
  const url = buildGitHubUrl(apiBase, pathname, params);
  return requestGitHubUrl(auth, url, options, operation);
}

export function resolveGitHubBaseFromAuth(
  auth: Record<string, unknown>,
): string {
  return resolveAuthApiBase(auth);
}

function collectValidatedPageRecords(
  data: unknown,
  resourceLabel: string,
  target: Record<string, unknown>[],
): void {
  if (!Array.isArray(data)) {
    throw new Error(
      `GitHub API returned an unexpected response shape for ${resourceLabel} (expected an array).`,
    );
  }

  for (const item of data) {
    if (!isPlainRecord(item)) {
      throw new Error(
        `GitHub API returned an unexpected item shape in ${resourceLabel} (expected an object).`,
      );
    }
    target.push(item);
  }
}

export async function fetchPaginatedGitHubArray(
  auth: Record<string, unknown>,
  pathname: string,
  params: Record<string, string | undefined>,
  resourceLabel: string,
  operation?: DesktopPluginOperationContext,
  fallbackOnInitial404?: { pathname: string; resourceLabel: string },
): Promise<Record<string, unknown>[]> {
  const apiBase = resolveAuthApiBase(auth);
  let activeLabel = resourceLabel;
  let firstUrl = buildGitHubUrl(apiBase, pathname, {
    ...params,
    per_page: "100",
    page: "1",
  });

  let firstResponse: GitHubJsonResponse;
  try {
    firstResponse = await requestGitHubUrl(auth, firstUrl, {}, operation);
  } catch (error) {
    if (fallbackOnInitial404 === undefined || !isGitHubNotFoundError(error)) {
      throw error;
    }
    activeLabel = fallbackOnInitial404.resourceLabel;
    firstUrl = buildGitHubUrl(apiBase, fallbackOnInitial404.pathname, {
      ...params,
      per_page: "100",
      page: "1",
    });
    firstResponse = await requestGitHubUrl(auth, firstUrl, {}, operation);
  }

  const visitedUrls = new Set<string>([firstUrl]);
  const collected: Record<string, unknown>[] = [];
  collectValidatedPageRecords(firstResponse.data, activeLabel, collected);

  let pagesFetched = 1;
  let nextUrl = parseNextLinkUrl(firstResponse.headers.get("link"), apiBase);

  while (nextUrl !== undefined) {
    if (visitedUrls.has(nextUrl)) {
      throw new Error(
        `GitHub API pagination Link header repeated a previously visited URL for ${activeLabel}.`,
      );
    }
    if (pagesFetched >= MAX_COLLECTION_PAGES) {
      throw new Error(
        `GitHub API pagination exceeded ${String(MAX_COLLECTION_PAGES)} pages for ${activeLabel}.`,
      );
    }

    visitedUrls.add(nextUrl);
    const response = await requestGitHubUrl(auth, nextUrl, {}, operation);
    collectValidatedPageRecords(response.data, activeLabel, collected);

    pagesFetched += 1;
    nextUrl = parseNextLinkUrl(response.headers.get("link"), apiBase);
  }

  return collected;
}
