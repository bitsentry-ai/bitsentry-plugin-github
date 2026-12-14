import {
  parseAllowedBaseUrls,
  parseJsonSafely,
  validateBaseUrl,
} from "@bitsentry/plugin-sdk/http";
import {
  boundedInteger,
  isPlainRecord,
  readOptionalString,
  readString,
  readStringArray,
} from "@bitsentry/plugin-sdk/parsers";

export const GITHUB_API_BASE = "https://api.github.com";
export const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;

const GITHUB_ALLOWED_BASE_URLS_ENV = "GITHUB_ALLOWED_BASE_URLS";
const GITHUB_OWNER_PATTERN =
  /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/;
const GITHUB_REPO_PATTERN = /^[A-Za-z0-9._-]{1,100}$/;
const POSITIVE_INT_PATTERN = /^[1-9]\d*$/;
const LINK_ENTRY_PATTERN = /<([^>]+)>\s*;\s*([^<]+)/g;
const LINK_REL_PATTERN = /(?:^|;)\s*rel=(?:"([^"]+)"|([^;\s,]+))/i;

export type RepoCursorState = {
  page: number;
  offset: number;
  done: boolean;
};

export function readScalarString(value: unknown, fallback = ""): string {
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed.length > 0) {
      return trimmed;
    }
    return fallback;
  }

  if (typeof value === "number" && Number.isFinite(value)) {
    return String(value);
  }

  if (typeof value === "boolean") {
    return String(value);
  }

  return fallback;
}

export function readDelimitedStringArray(value: unknown): string[] {
  if (Array.isArray(value)) {
    return readStringArray(value);
  }

  if (typeof value === "string") {
    return value
      .split(/\r?\n|,/)
      .map((item) => item.trim())
      .filter((item) => item.length > 0);
  }

  return [];
}

export function readPositiveLimit(
  value: unknown,
  fallback = DEFAULT_LIMIT,
): number {
  if (typeof value === "number") {
    return boundedInteger(value, fallback, MAX_LIMIT, 1);
  }

  const text = readOptionalString(value);
  if (text === undefined) {
    return fallback;
  }

  const parsed = Number(text);
  return boundedInteger(parsed, fallback, MAX_LIMIT, 1);
}

export function validateGitHubOwner(owner: string): string {
  const normalized = owner.trim();
  if (!GITHUB_OWNER_PATTERN.test(normalized)) {
    throw new Error(
      `Invalid GitHub owner "${normalized}". Owner must be 1 to 39 letters, digits, or single hyphens and cannot start or end with a hyphen.`,
    );
  }

  return normalized;
}

export function validateGitHubRepo(repo: string): string {
  const normalized = repo.trim();
  if (
    !GITHUB_REPO_PATTERN.test(normalized) ||
    normalized === "." ||
    normalized === ".."
  ) {
    throw new Error(
      `Invalid GitHub repository "${normalized}". Repository must be 1 to 100 letters, digits, dots, underscores, or hyphens and cannot be "." or "..".`,
    );
  }

  return normalized;
}

export function resolveOwner(
  input: Record<string, unknown>,
  auth: Record<string, unknown>,
): string {
  const owner =
    readOptionalString(input.owner) ??
    readOptionalString(input.orgSlug) ??
    readOptionalString(auth.orgSlug);
  if (owner === undefined) {
    throw new Error("GitHub owner or organization is required.");
  }

  return validateGitHubOwner(owner);
}

function deduplicateValidatedRepos(repos: readonly string[]): string[] {
  const seen = new Set<string>();
  const validated: string[] = [];

  for (const repo of repos) {
    const clean = validateGitHubRepo(repo);
    if (!seen.has(clean)) {
      seen.add(clean);
      validated.push(clean);
    }
  }

  return validated;
}

export function resolveRepos(
  input: Record<string, unknown>,
  auth: Record<string, unknown>,
): string[] {
  const directRepo = readOptionalString(input.repo);
  if (directRepo !== undefined) {
    return [validateGitHubRepo(directRepo)];
  }

  const projectIds = readDelimitedStringArray(input.projectIds);
  if (projectIds.length > 0) {
    return deduplicateValidatedRepos(projectIds);
  }

  const configured = readDelimitedStringArray(auth.projectIds ?? auth.repos);
  if (configured.length > 0) {
    return deduplicateValidatedRepos(configured);
  }

  throw new Error("GitHub repository is required.");
}

export function resolveRequiredRepo(input: Record<string, unknown>): string {
  const directRepo = readOptionalString(input.repo);
  if (directRepo === undefined) {
    throw new Error("GitHub repository is required to create an issue.");
  }

  return validateGitHubRepo(directRepo);
}

export function encodePathSegment(value: string): string {
  const normalized = value.trim();
  if (normalized.length === 0) {
    throw new Error("GitHub path segment cannot be empty.");
  }

  return encodeURIComponent(normalized);
}

function readGitHubAllowedBaseUrlsEnv(): string {
  if (typeof process === "undefined") {
    return "";
  }

  return readString(process.env[GITHUB_ALLOWED_BASE_URLS_ENV]);
}

function normalizeAllowedEntryForSdk(entry: string): string {
  const trimmed = entry.trim();
  if (trimmed.includes("://")) {
    return trimmed;
  }

  return `https://${trimmed}`;
}

function readAllowedGitHubBaseUrls(): string[] {
  const envValue = readGitHubAllowedBaseUrlsEnv();
  const extraEntries = envValue
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0)
    .map(normalizeAllowedEntryForSdk);

  const combined = [GITHUB_API_BASE, ...extraEntries].join(",");
  return parseAllowedBaseUrls(combined, [GITHUB_API_BASE]).filter((url) =>
    url.startsWith("https://"),
  );
}

export function resolveGitHubApiBase(value: unknown): string {
  const normalized = readString(value, GITHUB_API_BASE);
  let parsed: URL;
  try {
    parsed = new URL(normalized);
  } catch (cause) {
    throw new Error("GitHub API base URL is invalid.", { cause });
  }

  if (parsed.protocol !== "https:") {
    throw new Error("GitHub API base URL must use https://");
  }

  const validated = validateBaseUrl(normalized, { preservePath: true });
  const allowedOrigins = readAllowedGitHubBaseUrls();
  try {
    validateBaseUrl(validated.toString(), {
      preservePath: true,
      allowedOrigins,
    });
  } catch (cause) {
    throw new Error(
      `GitHub API base URL "${validated.host.toLowerCase()}" is not in the allowlist. Set ${GITHUB_ALLOWED_BASE_URLS_ENV} to allow enterprise instances.`,
      { cause },
    );
  }

  let pathname = "";
  if (validated.pathname !== "/") {
    pathname = validated.pathname.replace(/\/+$/, "");
  }
  return `${validated.origin}${pathname}`;
}

export function buildGitHubUrl(
  apiBase: string,
  pathname: string,
  params: Record<string, string | undefined> = {},
): string {
  const resolvedBase = resolveGitHubApiBase(apiBase);
  const url = new URL(`${resolvedBase}${pathname}`);

  for (const [key, value] of Object.entries(params)) {
    if (value === undefined) {
      continue;
    }

    const trimmed = value.trim();
    if (trimmed.length === 0) {
      continue;
    }

    url.searchParams.set(key, trimmed);
  }

  return url.toString();
}

function hasNextRelation(paramSegment: string): boolean {
  const match = LINK_REL_PATTERN.exec(paramSegment);
  if (match === null) {
    return false;
  }

  const relValue = match.at(1) ?? match.at(2) ?? "";
  return relValue.toLowerCase().split(/\s+/).includes("next");
}

function assertSameBaseOrigin(candidate: URL, apiBase: string): void {
  const base = new URL(apiBase);
  if (candidate.protocol !== "https:" || candidate.origin !== base.origin) {
    throw new Error(
      "GitHub API pagination Link header points to an unexpected origin.",
    );
  }

  const basePath = base.pathname.replace(/\/+$/, "");
  if (
    basePath.length > 0 &&
    candidate.pathname !== basePath &&
    !candidate.pathname.startsWith(`${basePath}/`)
  ) {
    throw new Error(
      "GitHub API pagination Link header points outside the configured API base path.",
    );
  }
}

export function parseNextLinkUrl(
  linkHeader: string | null,
  apiBase: string,
): string | undefined {
  if (linkHeader === null || linkHeader.trim().length === 0) {
    return undefined;
  }

  LINK_ENTRY_PATTERN.lastIndex = 0;
  for (
    let match = LINK_ENTRY_PATTERN.exec(linkHeader);
    match !== null;
    match = LINK_ENTRY_PATTERN.exec(linkHeader)
  ) {
    const rawUrl = match.at(1)?.trim();
    const params = match.at(2) ?? "";
    if (
      rawUrl === undefined ||
      rawUrl.length === 0 ||
      !hasNextRelation(params)
    ) {
      continue;
    }

    let parsed: URL;
    try {
      parsed = new URL(rawUrl, apiBase);
    } catch (cause) {
      throw new Error(
        "GitHub API pagination Link header contains an invalid URL.",
        {
          cause,
        },
      );
    }

    assertSameBaseOrigin(parsed, apiBase);
    return parsed.toString();
  }

  return undefined;
}

export function parseNextLinkPage(
  linkHeader: string | null,
  apiBase: string,
  currentPage: number,
): number | undefined {
  const nextUrl = parseNextLinkUrl(linkHeader, apiBase);
  if (nextUrl === undefined) {
    return undefined;
  }

  const pageParam = new URL(nextUrl).searchParams.get("page");
  if (pageParam === null || !POSITIVE_INT_PATTERN.test(pageParam)) {
    throw new Error(
      "GitHub API pagination Link header is missing a valid next page number.",
    );
  }

  const nextPage = Number.parseInt(pageParam, 10);
  if (nextPage <= currentPage) {
    throw new Error(
      "GitHub API pagination Link header did not advance past the current page.",
    );
  }

  return nextPage;
}

function defaultRepoCursor(): RepoCursorState {
  return { page: 1, offset: 0, done: false };
}

function parseRepoCursorEntry(entry: unknown): RepoCursorState {
  if (!isPlainRecord(entry)) {
    throw new Error(
      "GitHub pagination cursor has an invalid repository entry.",
    );
  }

  if (entry.done === true) {
    return { page: 1, offset: 0, done: true };
  }

  const page = entry.page;
  if (typeof page !== "number" || !Number.isInteger(page) || page < 1) {
    throw new Error(
      "GitHub pagination cursor page must be a positive integer.",
    );
  }

  const rawOffset = entry.offset ?? 0;
  if (
    typeof rawOffset !== "number" ||
    !Number.isInteger(rawOffset) ||
    rawOffset < 0
  ) {
    throw new Error(
      "GitHub pagination cursor offset must be a non-negative integer.",
    );
  }

  return { page, offset: rawOffset, done: false };
}

export function parseCursorMap(
  rawCursor: unknown,
  repos: readonly string[],
): Map<string, RepoCursorState> {
  const states = new Map<string, RepoCursorState>();
  const cursorText = readOptionalString(rawCursor);

  if (cursorText === undefined) {
    for (const repo of repos) {
      states.set(repo, defaultRepoCursor());
    }
    return states;
  }

  if (POSITIVE_INT_PATTERN.test(cursorText)) {
    const page = Number.parseInt(cursorText, 10);
    for (const repo of repos) {
      states.set(repo, { page, offset: 0, done: false });
    }
    return states;
  }

  const parsed = parseJsonSafely(cursorText, "GitHub pagination cursor");
  if (!parsed.ok || !isPlainRecord(parsed.value)) {
    throw new Error("GitHub pagination cursor is invalid.");
  }

  if (parsed.value.v !== 1 || !isPlainRecord(parsed.value.repos)) {
    throw new Error("GitHub pagination cursor format is unsupported.");
  }

  const repoEntries = parsed.value.repos;
  for (const repo of repos) {
    if (!Object.hasOwn(repoEntries, repo)) {
      states.set(repo, defaultRepoCursor());
      continue;
    }

    states.set(repo, parseRepoCursorEntry(repoEntries[repo]));
  }

  return states;
}

export function serializeCursorMap(
  repos: readonly string[],
  states: ReadonlyMap<string, RepoCursorState>,
): string | undefined {
  const hasRemaining = repos.some((repo) => {
    const state = states.get(repo);
    return state !== undefined && !state.done;
  });
  if (!hasRemaining) {
    return undefined;
  }

  if (repos.length === 1) {
    const onlyRepo = repos.at(0);
    if (onlyRepo !== undefined) {
      const onlyState = states.get(onlyRepo);
      if (
        onlyState !== undefined &&
        !onlyState.done &&
        onlyState.offset === 0
      ) {
        return String(onlyState.page);
      }
    }
  }

  const entries: [
    string,
    { done: true } | { page: number; offset?: number },
  ][] = [];

  for (const repo of repos) {
    const state = states.get(repo) ?? defaultRepoCursor();
    if (state.done) {
      entries.push([repo, { done: true }]);
    } else if (state.offset > 0) {
      entries.push([repo, { page: state.page, offset: state.offset }]);
    } else {
      entries.push([repo, { page: state.page }]);
    }
  }

  return JSON.stringify({ v: 1, repos: Object.fromEntries(entries) });
}
