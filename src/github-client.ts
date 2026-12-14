import type {
  DesktopPluginCodeActionContext as ActionContext,
  DesktopPluginCodeActionHandlerResult as ActionResult,
  DesktopPluginOperationContext as OperationContext,
} from "@bitsentry/plugin-sdk";
import * as http from "@bitsentry/plugin-sdk/http";
import * as p from "@bitsentry/plugin-sdk/parsers";
import { pluginSuccess } from "@bitsentry/plugin-sdk/runtime";

export const GITHUB_API_BASE = "https://api.github.com";
export const DEFAULT_LIMIT = 20;
export const DEFAULT_SEARCH_QUERY = "is:issue is:open";

const MAX_LIMIT = 100;
const MAX_ERROR_BODY_CHARS = 240;
const MAX_GITHUB_RESPONSE_BYTES = 10 * 1024 * 1024;
const MAX_COLLECTION_PAGES = 100;
const MAX_ISSUE_PAGES_PER_CALL = 20;
const GITHUB_SEARCH_MAX_RESULTS = 1000;
const INVALID_CURSOR = "GitHub pagination cursor is invalid.";
const CREATE_ISSUE_AMBIGUITY_NOTE =
  "The issue may have been created on GitHub; check the repository before retrying.";
const OWNER_RE = /^[A-Za-z0-9](?:[A-Za-z0-9_-]{0,38})$/;
const REPO_RE = /^[A-Za-z0-9._-]{1,100}$/;
const POS_INT_RE = /^[1-9]\d*$/;
const REPO_URL_RE = /\/repos\/([^/]+)\/([^/]+)$/;
const ALLOWED_STATES = new Set(["open", "closed", "all"]);
const IDLE_CURSOR: RepoCursorState = { page: 1, offset: 0, done: false };

type Rec = Record<string, unknown>;
type RepoCursorState = { page: number; offset: number; done: boolean };
type ParsedCursorMap = {
  perPage?: number;
  states: Map<string, RepoCursorState>;
};
type NormalizedIssue = ReturnType<typeof normalizeGitHubIssue>;
type RepoIssuesPage = { issues: NormalizedIssue[]; nextState: RepoCursorState };
type IssueRequest = {
  auth: Rec;
  input: Rec;
  owner: string;
  limit: number;
  perPage: number;
  apiBase: string;
  operation?: OperationContext;
};
type RepoFetcher = (
  req: IssueRequest,
  repo: string,
  state: RepoCursorState,
) => Promise<RepoIssuesPage>;

function remapError<T>(fn: () => T, match: string, message: string): T {
  try {
    return fn();
  } catch (cause) {
    if (cause instanceof Error && cause.message.includes(match)) {
      throw new Error(message, { cause });
    }
    throw cause;
  }
}

function expectShape<T>(
  parse: (v: unknown, l: string) => T,
  value: unknown,
  label: string,
): T {
  try {
    return parse(value, label);
  } catch (cause) {
    throw new Error(
      `GitHub API returned an unexpected response shape for ${label}.`,
      { cause },
    );
  }
}

const asRecord = (v: unknown, label: string) =>
  expectShape(p.requireRecord, v, label);
const asRecords = (v: unknown, label: string) =>
  expectShape(p.requireRecordArray, v, label);

function validateRepo(repo: string): string {
  const normalized = repo.trim();
  if (!REPO_RE.test(normalized) || normalized === "." || normalized === "..") {
    throw new Error(
      `Invalid GitHub repository "${normalized}". Repository must be 1 to 100 letters, digits, dots, underscores, or hyphens and cannot be "." or "..".`,
    );
  }
  return normalized;
}

function resolveOwner(input: Rec, auth: Rec): string {
  const raw =
    p.readOptionalString(input.owner) ??
    p.readOptionalString(input.orgSlug) ??
    p.readOptionalString(auth.orgSlug);
  if (raw === undefined) {
    throw new Error("GitHub owner or organization is required.");
  }
  if (!OWNER_RE.test(raw)) {
    throw new Error(
      `Invalid GitHub owner "${raw}". Owner must start with a letter or digit and use 1 to 39 letters, digits, hyphens, or underscores.`,
    );
  }
  return raw;
}

function resolveRepos(input: Rec, auth: Rec): string[] {
  const direct = p.readOptionalString(input.repo);
  if (direct !== undefined) return [validateRepo(direct)];
  let source = p.readDelimitedStringArray(input.projectIds);
  if (source.length === 0) {
    source = p.readDelimitedStringArray(auth.projectIds ?? auth.repos);
  }
  if (source.length === 0) throw new Error("GitHub repository is required.");
  const seen = new Set<string>();
  return source.map(validateRepo).filter((repo) => {
    const key = repo.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function resolveAuthApiBase(auth: Rec): string {
  const raw =
    p.readOptionalString(auth.apiBase) ?? p.readOptionalString(auth.baseUrl);
  return remapError(
    () =>
      http.resolveAllowedBaseUrl(raw, {
        defaultBaseUrl: GITHUB_API_BASE,
        builtinOrigins: [GITHUB_API_BASE],
        envVars: ["GITHUB_ALLOWED_BASE_URLS"],
        allowBareEnvHosts: true,
        serviceName: "GitHub API",
      }),
    "is not allowed; use https:",
    "GitHub API base URL must use https://",
  );
}

function buildUrl(
  base: string,
  pathname: string,
  params: Record<string, string | undefined> = {},
): string {
  const url = new URL(`${base}${pathname}`);
  for (const [key, value] of Object.entries(params)) {
    const trimmed = value?.trim();
    if (trimmed !== undefined && trimmed.length > 0) {
      url.searchParams.set(key, trimmed);
    }
  }
  return url.toString();
}

function parseNextLinkUrl(
  link: string | null,
  apiBase: string,
): string | undefined {
  const next = http.parseLinkHeader(link).find((e) => e.rels.includes("next"));
  if (next === undefined) return undefined;
  return remapError(
    () =>
      http.resolveSameOriginUrl(next.url, apiBase, {
        label: "GitHub API pagination Link header",
      }),
    "unexpected cross-origin destination",
    "GitHub API pagination Link header points to an unexpected origin.",
  );
}

function parseNextLinkPage(
  link: string | null,
  apiBase: string,
  currentPage: number,
): number | undefined {
  const nextUrl = parseNextLinkUrl(link, apiBase);
  if (nextUrl === undefined) return undefined;
  const pageParam = new URL(nextUrl).searchParams.get("page");
  if (pageParam === null || !POS_INT_RE.test(pageParam)) {
    throw new Error(
      "GitHub API pagination Link header is missing a valid next page number.",
    );
  }
  const nextPage = Number.parseInt(pageParam, 10);
  if (!Number.isSafeInteger(nextPage) || nextPage <= currentPage) {
    throw new Error(
      "GitHub API pagination Link header did not advance past the current page.",
    );
  }
  return nextPage;
}

function uniformCursor(
  repos: readonly string[],
  page: number,
): ParsedCursorMap {
  return {
    perPage: undefined,
    states: new Map(repos.map((r) => [r, { page, offset: 0, done: false }])),
  };
}

function readCursorInt(
  value: unknown,
  label: string,
  options?: p.RequireSafeIntOptions,
): number {
  try {
    return p.requireSafeInt(value, label, options);
  } catch (cause) {
    throw new Error(INVALID_CURSOR, { cause });
  }
}

function parseRepoCursor(entry: unknown): RepoCursorState {
  if (entry === undefined) return IDLE_CURSOR;
  if (!p.isPlainRecord(entry)) {
    throw new Error(
      "GitHub pagination cursor has an invalid repository entry.",
    );
  }
  if (entry.done === true) return { page: 1, offset: 0, done: true };
  const page = readCursorInt(entry.page, "GitHub pagination cursor page");
  const offset = readCursorInt(
    entry.offset,
    "GitHub pagination cursor offset",
    {
      min: 0,
      fallback: 0,
    },
  );
  return { page, offset, done: false };
}

function parseJsonCursor(
  raw: string,
  repos: readonly string[],
): ParsedCursorMap {
  const parsed = http.parseJsonSafely(raw, "GitHub pagination cursor");
  if (!parsed.ok || !p.isPlainRecord(parsed.value)) {
    throw new Error(INVALID_CURSOR);
  }
  const { v, repos: entries, perPage: rawPerPage } = parsed.value;
  if (v !== 1 || !p.isPlainRecord(entries)) {
    throw new Error("GitHub pagination cursor format is unsupported.");
  }
  let perPage: number | undefined;
  if (rawPerPage !== undefined) {
    perPage = readCursorInt(rawPerPage, "GitHub pagination cursor perPage", {
      min: 1,
      max: MAX_LIMIT,
    });
  }
  const read = (r: string) =>
    Object.hasOwn(entries, r) ? entries[r] : undefined;
  return {
    perPage,
    states: new Map(repos.map((r) => [r, parseRepoCursor(read(r))])),
  };
}

function parseCursorMap(
  raw: unknown,
  repos: readonly string[],
): ParsedCursorMap {
  if (raw == null || (typeof raw === "string" && raw.trim().length === 0)) {
    return uniformCursor(repos, 1);
  }
  if (typeof raw === "number") {
    if (!Number.isSafeInteger(raw) || raw < 1) throw new Error(INVALID_CURSOR);
    return uniformCursor(repos, raw);
  }
  if (typeof raw !== "string") throw new Error(INVALID_CURSOR);
  const trimmed = raw.trim();
  if (POS_INT_RE.test(trimmed)) {
    const page = Number.parseInt(trimmed, 10);
    if (!Number.isSafeInteger(page)) throw new Error(INVALID_CURSOR);
    return uniformCursor(repos, page);
  }
  return parseJsonCursor(trimmed, repos);
}

function serializeCursorMap(
  repos: readonly string[],
  states: ReadonlyMap<string, RepoCursorState>,
  perPage: number,
): string | undefined {
  if (!repos.some((r) => states.get(r)?.done === false)) return undefined;
  const entries = repos.map((repo): [string, object] => {
    const s = states.get(repo) ?? IDLE_CURSOR;
    if (s.done) return [repo, { done: true }];
    if (s.offset > 0) return [repo, { page: s.page, offset: s.offset }];
    return [repo, { page: s.page }];
  });
  return JSON.stringify({ v: 1, perPage, repos: Object.fromEntries(entries) });
}

function formatResetSuffix(detail: string, headers?: Headers): string {
  const raw = headers?.get("x-ratelimit-reset")?.trim() ?? "";
  if (!/^\d+$/.test(raw)) return "";
  const date = new Date(Number.parseInt(raw, 10) * 1000);
  if (!Number.isFinite(date.getTime())) return "";
  const sep = detail.endsWith(".") ? " " : ". ";
  return `${sep}Resets at ${date.toISOString()}.`;
}

function formatHttpError(
  status: number,
  body: string,
  headers: Headers | undefined,
  secrets: readonly string[],
): string {
  const opts = { secrets, maxChars: MAX_ERROR_BODY_CHARS };
  const detail =
    http.extractJsonErrorField(body, { ...opts, fields: ["message"] }) ??
    (http.redactText(body, { ...opts, collapseWhitespace: true }) ||
      "Unknown GitHub API error");
  const retry = headers?.get("retry-after")?.trim() ?? "";
  const retryPart = retry.length > 0 ? ` (Retry-After: ${retry})` : "";
  if (status === 429) {
    return `GitHub API 429 (rate limit exceeded): ${detail}${retryPart}${formatResetSuffix(detail, headers)}`;
  }
  if (status !== 403) return `GitHub API ${String(status)}: ${detail}`;
  const lower = detail.toLowerCase();
  if (
    retry.length > 0 ||
    lower.includes("secondary rate limit") ||
    lower.includes("abuse detection")
  ) {
    return `GitHub API 403 (secondary rate limit): ${detail}${retryPart}`;
  }
  if (
    headers?.get("x-ratelimit-remaining")?.trim() === "0" ||
    lower.includes("rate limit exceeded")
  ) {
    return `GitHub API 403 (rate limit exceeded): ${detail}${formatResetSuffix(detail, headers)}`;
  }
  return `GitHub API 403 (permission denied): ${detail}`;
}

async function requestGitHubUrl(
  auth: Rec,
  url: string,
  operation?: OperationContext,
  postBody?: unknown,
) {
  const accessToken = p.readOptionalString(auth.accessToken);
  const secrets = http.collectSecrets(auth.accessToken);
  const headers = new Headers({
    Accept: "application/vnd.github+json",
    "User-Agent": "bitsentry-superterminal-plugin",
    "X-GitHub-Api-Version": "2022-11-28",
  });
  if (accessToken !== undefined) {
    headers.set("Authorization", `Bearer ${accessToken}`);
  }
  const result = await http.fetchJson(url, {
    method: postBody === undefined ? "GET" : "POST",
    headers,
    jsonBody: postBody,
    operation,
    maxBytes: MAX_GITHUB_RESPONSE_BYTES,
    secrets,
    label: "GitHub API response",
  });
  if (result.ok) return result;
  if (result.status >= 200 && result.status < 300) {
    throw new http.PluginHttpError(result.status, result.error);
  }
  if (result.status > 0) {
    const body = result.bodyText ?? "";
    throw new http.PluginHttpError(
      result.status,
      formatHttpError(result.status, body, result.headers, secrets),
    );
  }
  throw new Error(result.error);
}

async function fetchPaginatedArray(
  auth: Rec,
  pathname: string,
  params: Record<string, string | undefined>,
  label: string,
  operation?: OperationContext,
  fallback?: { pathname: string; label: string },
): Promise<Rec[]> {
  const apiBase = resolveAuthApiBase(auth);
  const page1 = (path: string) =>
    buildUrl(apiBase, path, { ...params, per_page: "100", page: "1" });
  let activeLabel = label;
  let url: string | undefined = page1(pathname);
  const visited = new Set<string>();
  const collected: Rec[] = [];

  while (url !== undefined) {
    if (visited.has(url)) {
      throw new Error(
        `GitHub API pagination Link header repeated a previously visited URL for ${activeLabel}.`,
      );
    }
    if (visited.size >= MAX_COLLECTION_PAGES) {
      throw new Error(
        `GitHub API pagination exceeded ${String(MAX_COLLECTION_PAGES)} pages for ${activeLabel}. Narrow the owner or filter and try again.`,
      );
    }
    visited.add(url);
    let response;
    try {
      response = await requestGitHubUrl(auth, url, operation);
    } catch (error) {
      const isInitial404 =
        visited.size === 1 &&
        error instanceof http.PluginHttpError &&
        error.status === 404;
      if (fallback === undefined || !isInitial404) throw error;
      activeLabel = fallback.label;
      url = page1(fallback.pathname);
      visited.clear();
      visited.add(url);
      response = await requestGitHubUrl(auth, url, operation);
    }
    collected.push(...asRecords(response.data, activeLabel));
    url = parseNextLinkUrl(response.headers.get("link"), apiBase);
  }
  return collected;
}

const isPullRequest = (issue: Rec): boolean =>
  p.readOptionalRecord(issue.pull_request)?.url !== undefined;

function resolveIssueRepo(owner: string, repo: string, record: Rec) {
  const url = p.readOptionalString(record.repository_url);
  if (url === undefined) return { owner, repo };
  try {
    const m = REPO_URL_RE.exec(new URL(url).pathname.replace(/\/+$/, ""));
    const [o, r] = [m?.at(1), m?.at(2)];
    if (o !== undefined && r !== undefined) {
      return { owner: decodeURIComponent(o), repo: decodeURIComponent(r) };
    }
  } catch {
    return { owner, repo };
  }
  return { owner, repo };
}

function normalizeGitHubIssue(owner: string, repo: string, record: Rec) {
  const number = p.readScalarString(record.number);
  const htmlUrl = p.readString(record.html_url);
  const comments = p.readOptionalNumber(record.comments);
  const labels = p.readRecordArray(record.labels).flatMap((l) => {
    const name = p.readOptionalString(l.name);
    return name === undefined ? [] : [name];
  });
  const state = p.readString(record.state, "open");
  const createdAt = p.readString(record.created_at);
  const updatedAt = p.readString(record.updated_at);
  const externalIssueId = `${owner}/${repo}#${number}`;

  return {
    id: externalIssueId,
    externalIssueId,
    externalShortId: `#${number}`,
    title: p.readString(record.title, "Untitled GitHub issue"),
    message: p.readString(record.body),
    status: state,
    state,
    level: state === "open" ? "error" : "info",
    type: isPullRequest(record) ? "pull_request" : "issue",
    platform: "github",
    projectIdentifier: `${owner}/${repo}`,
    createdAt,
    updatedAt,
    lastSeen: updatedAt.length > 0 ? updatedAt : createdAt,
    eventCount: comments === undefined ? 1 : comments + 1,
    url: htmlUrl,
    tags: labels.map((value) => ({ key: "label", value })),
    metadata: {
      owner,
      repo,
      number,
      htmlUrl,
      labels,
      user: p.readString(p.readRecord(record.user).login),
    },
  };
}

async function runPerRepoIssues(
  ctx: ActionContext,
  strictLimit: boolean,
  fetchRepo: RepoFetcher,
): Promise<ActionResult> {
  const auth = p.readRecord(ctx.auth);
  const input = p.readRecord(ctx.input);
  const owner = resolveOwner(input, auth);
  const repos = resolveRepos(input, auth);
  const rawLimit = p.readOptionalNumber(input.limit);
  const limit = p.boundedInteger(rawLimit, DEFAULT_LIMIT, MAX_LIMIT, 1);
  const apiBase = resolveAuthApiBase(auth);
  const cursor = parseCursorMap(input.cursor, repos);
  if (strictLimit && cursor.perPage !== undefined && cursor.perPage !== limit) {
    throw new Error(
      `GitHub search pagination cursor was created for limit ${String(cursor.perPage)} and cannot be resumed with limit ${String(limit)}.`,
    );
  }
  const perPage = cursor.perPage ?? limit;
  const req = {
    auth,
    input,
    owner,
    limit,
    perPage,
    apiBase,
    operation: ctx.operation,
  };
  const nextStates = new Map<string, RepoCursorState>();
  const issues: NormalizedIssue[] = [];
  for (const repo of repos) {
    const initial = cursor.states.get(repo) ?? IDLE_CURSOR;
    try {
      const res = await fetchRepo(req, repo, initial);
      issues.push(...res.issues);
      nextStates.set(repo, res.nextState);
    } catch (error) {
      if (repos.length <= 1) throw error;
      const msg = error instanceof Error ? error.message : String(error);
      throw new Error(`Failed for ${owner}/${repo}: ${msg}`, { cause: error });
    }
  }
  const nextCursor = serializeCursorMap(repos, nextStates, perPage);
  return pluginSuccess(`Fetched ${String(issues.length)} GitHub issues.`, {
    issues,
    hasMore: nextCursor !== undefined,
    nextCursor,
  });
}

async function listIssuesForRepo(
  req: IssueRequest,
  repo: string,
  initial: RepoCursorState,
): Promise<RepoIssuesPage> {
  if (initial.done) return { issues: [], nextState: initial };
  const pathname = `/repos/${encodeURIComponent(req.owner)}/${encodeURIComponent(repo)}/issues`;
  const labels = p.readDelimitedStringArray(req.input.labels).join(",");
  const rawState = p.readString(req.input.state, "open");
  const baseParams = {
    state: ALLOWED_STATES.has(rawState) ? rawState : "open",
    sort: p.readString(req.input.sort, "updated"),
    direction: p.readString(req.input.direction, "desc"),
    labels: labels.length > 0 ? labels : undefined,
    since: p.readOptionalString(req.input.since),
    per_page: String(req.perPage),
  };
  let page = initial.page;
  let offset = initial.offset;
  const collected: NormalizedIssue[] = [];
  let pages = 0;

  while (collected.length < req.limit && pages < MAX_ISSUE_PAGES_PER_CALL) {
    const url = buildUrl(req.apiBase, pathname, {
      ...baseParams,
      page: String(page),
    });
    const res = await requestGitHubUrl(req.auth, url, req.operation);
    pages += 1;

    const filtered = asRecords(res.data, "issues list").filter(
      (i) => !isPullRequest(i),
    );
    const taken = filtered.slice(offset, offset + req.limit - collected.length);
    collected.push(
      ...taken.map((i) => normalizeGitHubIssue(req.owner, repo, i)),
    );

    const nextOffset = offset + taken.length;
    if (nextOffset < filtered.length) {
      return {
        issues: collected,
        nextState: { page, offset: nextOffset, done: false },
      };
    }
    const nextPage = parseNextLinkPage(
      res.headers.get("link"),
      req.apiBase,
      page,
    );
    if (nextPage === undefined) {
      return { issues: collected, nextState: { page, offset: 0, done: true } };
    }
    page = nextPage;
    offset = 0;
  }
  return { issues: collected, nextState: { page, offset, done: false } };
}

export function listGitHubIssues(ctx: ActionContext): Promise<ActionResult> {
  return runPerRepoIssues(ctx, false, listIssuesForRepo);
}

function resolveSearchNextPage(
  link: string | null,
  req: IssueRequest,
  page: number,
  count: number,
  total: unknown,
): number | undefined {
  if (link !== null && link.trim().length > 0) {
    return parseNextLinkPage(link, req.apiBase, page);
  }
  if (
    typeof total !== "number" ||
    !Number.isInteger(total) ||
    total < 0 ||
    count <= 0
  ) {
    return undefined;
  }
  const capped = Math.min(total, GITHUB_SEARCH_MAX_RESULTS);
  return page * req.limit < capped ? page + 1 : undefined;
}

export function queryGitHubIssues(ctx: ActionContext): Promise<ActionResult> {
  return runPerRepoIssues(ctx, true, async (req, repo, state) => {
    if (state.done) return { issues: [], nextState: state };
    let rawQuery = p.readString(req.input.query);
    if (rawQuery.length === 0 || rawQuery === "*") {
      rawQuery = DEFAULT_SEARCH_QUERY;
    }
    const url = buildUrl(req.apiBase, "/search/issues", {
      q: `repo:${req.owner}/${repo} ${rawQuery}`,
      sort: "updated",
      order: "desc",
      per_page: String(req.limit),
      page: String(state.page),
    });
    const res = await requestGitHubUrl(req.auth, url, req.operation);
    const record = asRecord(res.data, "issue search");
    const items = asRecords(record.items, "issue search items");
    const issues = items.map((item) => {
      const id = resolveIssueRepo(req.owner, repo, item);
      return normalizeGitHubIssue(id.owner, id.repo, item);
    });
    const link = res.headers.get("link");
    const nextPage = resolveSearchNextPage(
      link,
      req,
      state.page,
      items.length,
      record.total_count,
    );
    if (nextPage === undefined) {
      return { issues, nextState: { page: state.page, offset: 0, done: true } };
    }
    return { issues, nextState: { page: nextPage, offset: 0, done: false } };
  });
}

function buildCreateIssueBody(input: Rec): Rec {
  const body: Rec = {
    title: p.requireString(input.title, "GitHub issue title"),
  };
  const description = p.readOptionalString(input.body);
  const labels = p.readDelimitedStringArray(input.labels);
  const assignees = p.readDelimitedStringArray(input.assignees);
  if (description !== undefined) body.body = description;
  if (labels.length > 0) body.labels = labels;
  if (assignees.length > 0) body.assignees = assignees;
  const milestoneText = p.readScalarString(input.milestone);
  if (milestoneText.length > 0) {
    const milestone = Number(milestoneText);
    if (!Number.isInteger(milestone) || milestone < 1) {
      throw new Error("GitHub issue milestone must be a positive integer.");
    }
    body.milestone = milestone;
  }
  return body;
}

export async function createGitHubIssue(
  ctx: ActionContext,
): Promise<ActionResult> {
  const auth = p.readRecord(ctx.auth);
  const input = p.readRecord(ctx.input);
  const owner = resolveOwner(input, auth);
  const directRepo = p.readOptionalString(input.repo);
  if (directRepo === undefined) {
    throw new Error("GitHub repository is required to create an issue.");
  }
  const repo = validateRepo(directRepo);
  const body = buildCreateIssueBody(input);
  const url = buildUrl(
    resolveAuthApiBase(auth),
    `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues`,
  );
  try {
    const res = await requestGitHubUrl(auth, url, ctx.operation, body);
    const created = asRecord(res.data, "created issue");
    const num = p.readScalarString(created.number);
    let summary = `Created GitHub issue in ${owner}/${repo}.`;
    if (num.length > 0) {
      summary = `Created GitHub issue ${owner}/${repo}#${num}.`;
    }
    return pluginSuccess(summary, created, res.status);
  } catch (error) {
    const isClient =
      error instanceof http.PluginHttpError &&
      error.status >= 400 &&
      error.status < 500;
    if (isClient) throw error;
    const detail = error instanceof Error ? error.message : "Request failed.";
    throw new Error(`${detail} ${CREATE_ISSUE_AMBIGUITY_NOTE}`, {
      cause: error,
    });
  }
}

function normalizeOrg(org: Rec) {
  const slug = p.readScalarString(org.login, p.readScalarString(org.id));
  if (slug.length === 0) {
    throw new Error(
      "GitHub API returned an organization record without a valid login.",
    );
  }
  return { slug, name: p.readString(org.name, slug) };
}

function normalizeRepo(repo: Rec) {
  const name = p.readOptionalString(repo.name);
  if (name === undefined) {
    throw new Error(
      "GitHub API returned a repository record without a valid name.",
    );
  }
  const fullName = p.readString(repo.full_name, name);
  const organizationId = p.readString(p.readRecord(repo.owner).login);
  return { id: fullName, slug: name, name: fullName, organizationId };
}

export async function listGitHubOrganizations(ctx: ActionContext) {
  const raw = await fetchPaginatedArray(
    p.readRecord(ctx.auth),
    "/user/orgs",
    {},
    "organizations list",
    ctx.operation,
  );
  const data = raw.map(normalizeOrg);
  return pluginSuccess(
    `Fetched ${String(data.length)} GitHub organizations.`,
    data,
  );
}

export async function listGitHubProjects(ctx: ActionContext) {
  const auth = p.readRecord(ctx.auth);
  const owner = encodeURIComponent(resolveOwner(p.readRecord(ctx.input), auth));
  const raw = await fetchPaginatedArray(
    auth,
    `/orgs/${owner}/repos`,
    { type: "all" },
    "organization repositories",
    ctx.operation,
    { pathname: `/users/${owner}/repos`, label: "user repositories" },
  );
  const data = raw.map(normalizeRepo);
  return pluginSuccess(
    `Fetched ${String(data.length)} GitHub repositories.`,
    data,
  );
}
