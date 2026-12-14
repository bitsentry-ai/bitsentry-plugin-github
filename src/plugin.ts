import {
  pluginSuccess,
  type DesktopCodePlugin,
  type DesktopPluginBuildDataSourceAuthContext,
  type DesktopPluginBuildDataSourceProbeAuthContext,
  type DesktopPluginCodeActionContext,
  type DesktopPluginCodeActionHandlerResult,
  type DesktopPluginOperationContext,
  type DesktopPluginPersistedDataSourceSetup,
  type DesktopPluginResolveDataSourceSetupContext,
} from "@bitsentry/plugin-sdk";
import { readOptionalString, readRecord } from "@bitsentry/plugin-sdk/parsers";

import {
  fetchPaginatedGitHubArray,
  requestGitHubJson,
  resolveGitHubBaseFromAuth,
} from "./github-http.js";
import {
  assertPlainRecordResponse,
  assertRecordArray,
  assertSearchIssuesResponse,
  buildCreateIssueBody,
  buildIssueParams,
  buildSearchQuery,
  isGitHubPullRequestIssue,
  normalizeGitHubIssue,
  normalizeOrganization,
  normalizeRepository,
  resolveIssueRepositoryIdentity,
  type NormalizedGitHubIssue,
} from "./github-normalize.js";
import {
  DEFAULT_LIMIT,
  encodePathSegment,
  GITHUB_API_BASE,
  parseCursorMap,
  parseNextLinkPage,
  readDelimitedStringArray,
  readPositiveLimit,
  readScalarString,
  resolveOwner,
  resolveRepos,
  resolveRequiredRepo,
  serializeCursorMap,
  type RepoCursorState,
} from "./github-validation.js";

const MAX_ISSUE_PAGES_PER_CALL = 20;
const GITHUB_SEARCH_MAX_RESULTS = 1000;
const CREATE_ISSUE_AMBIGUITY_NOTE =
  "The issue may have been created on GitHub; check the repository before retrying.";

type RepoIssuesPageResult = {
  issues: NormalizedGitHubIssue[];
  nextState: RepoCursorState;
};

function wrapMultiRepoError(
  error: unknown,
  owner: string,
  repo: string,
  repoCount: number,
): Error {
  const baseMessage = error instanceof Error ? error.message : String(error);
  if (repoCount <= 1) {
    return error instanceof Error ? error : new Error(baseMessage);
  }
  return new Error(`Failed for ${owner}/${repo}: ${baseMessage}`, {
    cause: error,
  });
}

async function listIssuesForRepo(
  auth: Record<string, unknown>,
  owner: string,
  repo: string,
  input: Record<string, unknown>,
  limit: number,
  perPage: number,
  initialCursor: RepoCursorState,
  operation?: DesktopPluginOperationContext,
): Promise<RepoIssuesPageResult> {
  if (initialCursor.done) {
    return { issues: [], nextState: initialCursor };
  }

  const apiBase = resolveGitHubBaseFromAuth(auth);
  const pathname = `/repos/${encodePathSegment(owner)}/${encodePathSegment(repo)}/issues`;
  let currentPage = initialCursor.page;
  let currentOffset = initialCursor.offset;
  const collected: NormalizedGitHubIssue[] = [];
  let pagesFetched = 0;

  while (collected.length < limit && pagesFetched < MAX_ISSUE_PAGES_PER_CALL) {
    const response = await requestGitHubJson(
      auth,
      pathname,
      buildIssueParams(input, perPage, currentPage),
      {},
      operation,
    );
    pagesFetched += 1;

    const rawRecords = assertRecordArray(response.data, "issues list");
    const filteredIssues = rawRecords.filter(
      (issue) => !isGitHubPullRequestIssue(issue),
    );

    const remainingOnPage = filteredIssues.slice(currentOffset);
    const needed = limit - collected.length;
    const taken = remainingOnPage.slice(0, needed);
    for (const issue of taken) {
      collected.push(normalizeGitHubIssue(owner, repo, issue));
    }

    const nextOffset = currentOffset + taken.length;
    if (nextOffset < filteredIssues.length) {
      return {
        issues: collected,
        nextState: { page: currentPage, offset: nextOffset, done: false },
      };
    }

    const nextApiPage = parseNextLinkPage(
      response.headers.get("link"),
      apiBase,
      currentPage,
    );
    if (nextApiPage === undefined) {
      return {
        issues: collected,
        nextState: { page: currentPage, offset: 0, done: true },
      };
    }

    currentPage = nextApiPage;
    currentOffset = 0;
  }

  return {
    issues: collected,
    nextState: { page: currentPage, offset: currentOffset, done: false },
  };
}

async function listGitHubIssues(
  context: DesktopPluginCodeActionContext,
): Promise<DesktopPluginCodeActionHandlerResult> {
  const auth = readRecord(context.auth);
  const input = readRecord(context.input);
  const owner = resolveOwner(input, auth);
  const repos = resolveRepos(input, auth);
  const limit = readPositiveLimit(input.limit);
  const parsedCursor = parseCursorMap(input.cursor, repos);
  const fetchPerPage = parsedCursor.perPage ?? limit;
  const nextStates = new Map<string, RepoCursorState>();
  const issues: NormalizedGitHubIssue[] = [];

  for (const repo of repos) {
    const initialState = parsedCursor.states.get(repo) ?? {
      page: 1,
      offset: 0,
      done: false,
    };
    let pageResult: RepoIssuesPageResult;
    try {
      pageResult = await listIssuesForRepo(
        auth,
        owner,
        repo,
        input,
        limit,
        fetchPerPage,
        initialState,
        context.operation,
      );
    } catch (error) {
      throw wrapMultiRepoError(error, owner, repo, repos.length);
    }
    issues.push(...pageResult.issues);
    nextStates.set(repo, pageResult.nextState);
  }

  const nextCursor = serializeCursorMap(repos, nextStates, fetchPerPage);
  const hasMore = nextCursor !== undefined;

  return pluginSuccess(`Fetched ${String(issues.length)} GitHub issues.`, {
    issues,
    hasMore,
    nextCursor,
  });
}

function resolveSearchNextPage(
  linkHeader: string | null,
  apiBase: string,
  currentPage: number,
  limit: number,
  itemCount: number,
  totalCount: number | undefined,
): number | undefined {
  if (linkHeader !== null && linkHeader.trim().length > 0) {
    return parseNextLinkPage(linkHeader, apiBase, currentPage);
  }

  if (totalCount !== undefined && itemCount > 0) {
    const cappedTotal = Math.min(totalCount, GITHUB_SEARCH_MAX_RESULTS);
    if (currentPage * limit < cappedTotal) {
      return currentPage + 1;
    }
  }

  return undefined;
}

async function queryGitHubIssues(
  context: DesktopPluginCodeActionContext,
): Promise<DesktopPluginCodeActionHandlerResult> {
  const auth = readRecord(context.auth);
  const input = readRecord(context.input);
  const owner = resolveOwner(input, auth);
  const repos = resolveRepos(input, auth);
  const limit = readPositiveLimit(input.limit);
  const apiBase = resolveGitHubBaseFromAuth(auth);
  const parsedCursor = parseCursorMap(input.cursor, repos);

  if (parsedCursor.perPage !== undefined && parsedCursor.perPage !== limit) {
    throw new Error(
      `GitHub search pagination cursor was created for limit ${String(parsedCursor.perPage)} and cannot be resumed with limit ${String(limit)}.`,
    );
  }

  const nextStates = new Map<string, RepoCursorState>();
  const issues: NormalizedGitHubIssue[] = [];

  for (const repo of repos) {
    const state = parsedCursor.states.get(repo) ?? {
      page: 1,
      offset: 0,
      done: false,
    };
    if (state.done) {
      nextStates.set(repo, state);
      continue;
    }

    let response;
    try {
      response = await requestGitHubJson(
        auth,
        "/search/issues",
        {
          q: buildSearchQuery(input, owner, repo),
          sort: "updated",
          order: "desc",
          per_page: String(limit),
          page: String(state.page),
        },
        {},
        context.operation,
      );
    } catch (error) {
      throw wrapMultiRepoError(error, owner, repo, repos.length);
    }

    const parsed = assertSearchIssuesResponse(response.data);
    for (const item of parsed.items) {
      const identity = resolveIssueRepositoryIdentity(owner, repo, item);
      issues.push(normalizeGitHubIssue(identity.owner, identity.repo, item));
    }

    const nextPage = resolveSearchNextPage(
      response.headers.get("link"),
      apiBase,
      state.page,
      limit,
      parsed.items.length,
      parsed.totalCount,
    );

    if (nextPage === undefined) {
      nextStates.set(repo, { page: state.page, offset: 0, done: true });
    } else {
      nextStates.set(repo, { page: nextPage, offset: 0, done: false });
    }
  }

  const nextCursor = serializeCursorMap(repos, nextStates, limit);
  const hasMore = nextCursor !== undefined;

  return pluginSuccess(`Fetched ${String(issues.length)} GitHub issues.`, {
    issues,
    hasMore,
    nextCursor,
  });
}

function shouldWarnPossibleIssueCreation(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return true;
  }
  if (/^GitHub API 4\d\d\b/.test(error.message)) {
    return false;
  }
  return true;
}

async function createGitHubIssue(
  context: DesktopPluginCodeActionContext,
): Promise<DesktopPluginCodeActionHandlerResult> {
  const auth = readRecord(context.auth);
  const input = readRecord(context.input);
  const owner = resolveOwner(input, auth);
  const repo = resolveRequiredRepo(input);
  const body = buildCreateIssueBody(input);
  resolveGitHubBaseFromAuth(auth);

  const pathname = `/repos/${encodePathSegment(owner)}/${encodePathSegment(repo)}/issues`;
  let result;
  try {
    result = await requestGitHubJson(
      auth,
      pathname,
      {},
      {
        method: "POST",
        body,
      },
      context.operation,
    );
  } catch (error) {
    if (shouldWarnPossibleIssueCreation(error)) {
      const detail = error instanceof Error ? error.message : "Request failed.";
      throw new Error(`${detail} ${CREATE_ISSUE_AMBIGUITY_NOTE}`, {
        cause: error,
      });
    }
    throw error;
  }

  let created: Record<string, unknown>;
  try {
    created = assertPlainRecordResponse(result.data, "created issue");
  } catch (error) {
    const detail = error instanceof Error ? error.message : "Invalid response.";
    throw new Error(`${detail} ${CREATE_ISSUE_AMBIGUITY_NOTE}`, {
      cause: error,
    });
  }

  const issueNumber = readScalarString(created.number);
  let summary = `Created GitHub issue in ${owner}/${repo}.`;
  if (issueNumber.length > 0) {
    summary = `Created GitHub issue ${owner}/${repo}#${issueNumber}.`;
  }

  return pluginSuccess(summary, created, result.status);
}

async function listGitHubOrganizations(
  context: DesktopPluginCodeActionContext,
): Promise<DesktopPluginCodeActionHandlerResult> {
  const auth = readRecord(context.auth);
  const rawOrgs = await fetchPaginatedGitHubArray(
    auth,
    "/user/orgs",
    {},
    "organizations list",
    context.operation,
  );
  const data = rawOrgs.map(normalizeOrganization);

  return pluginSuccess(
    `Fetched ${String(data.length)} GitHub organizations.`,
    data,
  );
}

async function listGitHubProjects(
  context: DesktopPluginCodeActionContext,
): Promise<DesktopPluginCodeActionHandlerResult> {
  const auth = readRecord(context.auth);
  const input = readRecord(context.input);
  const owner = resolveOwner(input, auth);
  const encodedOwner = encodePathSegment(owner);

  const rawRepos = await fetchPaginatedGitHubArray(
    auth,
    `/orgs/${encodedOwner}/repos`,
    { type: "all" },
    "organization repositories",
    context.operation,
    {
      pathname: `/users/${encodedOwner}/repos`,
      resourceLabel: "user repositories",
    },
  );

  const data = rawRepos.map(normalizeRepository);

  return pluginSuccess(
    `Fetched ${String(data.length)} GitHub repositories.`,
    data,
  );
}

function resolveGitHubErrorSourceSetup(
  context: DesktopPluginResolveDataSourceSetupContext,
): DesktopPluginPersistedDataSourceSetup {
  const setupValues = readRecord(context.setupValues);
  const accessToken = readOptionalString(setupValues.accessToken);
  const owner = readOptionalString(setupValues.owner);
  const repos = readDelimitedStringArray(setupValues.repos);
  const apiBase = readOptionalString(setupValues.apiBase);
  const configuration: Record<string, unknown> = {};

  if (owner !== undefined) {
    configuration.orgSlug = owner;
  }
  if (repos.length > 0) {
    configuration.projectIds = repos;
  }
  if (apiBase !== undefined) {
    configuration.baseUrl = apiBase;
  }

  return {
    accessTokenRef: accessToken,
    configuration,
  };
}

function buildGitHubErrorSourceAuthFromParts(
  accessTokenRef: unknown,
  configuration: unknown,
): Record<string, unknown> {
  const config = readRecord(configuration);
  const auth: Record<string, unknown> = { ...config };
  const accessToken = readOptionalString(accessTokenRef);
  if (accessToken !== undefined) {
    auth.accessToken = accessToken;
  }
  if (Array.isArray(config.projectIds)) {
    auth.repos = config.projectIds;
  }

  return auth;
}

function buildGitHubErrorSourceAuth(
  context: DesktopPluginBuildDataSourceAuthContext,
): Record<string, unknown> {
  return buildGitHubErrorSourceAuthFromParts(
    context.source.accessTokenRef,
    context.source.configuration,
  );
}

function buildGitHubErrorSourceProbeAuth(
  context: DesktopPluginBuildDataSourceProbeAuthContext,
): Record<string, unknown> {
  return buildGitHubErrorSourceAuthFromParts(
    context.persistedSetup.accessTokenRef,
    context.persistedSetup.configuration,
  );
}

const plugin: DesktopCodePlugin = {
  type: "data_source",
  id: "github",
  name: "GitHub",
  version: "0.1.0",
  description: "Queries GitHub repositories and issues, and creates issues.",
  metadata: {
    dataSource: {
      sourceType: "github",
      setupFields: [
        {
          key: "accessToken",
          label: "GitHub token",
          description:
            "Personal access token or fine-grained token for GitHub.",
          required: true,
          control: "password",
        },
        {
          key: "owner",
          label: "Owner or organization",
          placeholder: "bitsentry-ai",
          required: true,
          control: "text",
        },
        {
          key: "repos",
          label: "Repositories",
          placeholder: "monorepo\nrunbooks",
          description: "Repository names to ingest issues from.",
          required: true,
          control: "multiline_list",
        },
        {
          key: "apiBase",
          label: "GitHub API base URL",
          placeholder: GITHUB_API_BASE,
          required: false,
          control: "text",
        },
      ],
    },
  },
  dataSource: {
    resolveSetup: resolveGitHubErrorSourceSetup,
    buildAuth: buildGitHubErrorSourceAuth,
    buildProbeAuth: buildGitHubErrorSourceProbeAuth,
  },
  auth: {
    fields: [
      {
        key: "accessToken",
        label: "GitHub token",
        type: "string",
        required: false,
        secret: true,
      },
      {
        key: "apiBase",
        label: "GitHub API base URL",
        type: "string",
        required: false,
        defaultValue: GITHUB_API_BASE,
      },
    ],
  },
  actions: [
    {
      id: "list_organizations",
      title: "List GitHub organizations",
      description: "List organizations visible to the GitHub token.",
      riskLevel: "read",
      fields: [],
      execute: listGitHubOrganizations,
    },
    {
      id: "list_projects",
      title: "List GitHub repositories",
      description: "List repositories for a GitHub organization.",
      riskLevel: "read",
      fields: [
        {
          key: "orgSlug",
          label: "Owner or organization",
          type: "string",
          required: true,
        },
      ],
      execute: listGitHubProjects,
    },
    {
      id: "list_issues",
      title: "List GitHub issues",
      description: "Retrieve issues for one or more repositories.",
      riskLevel: "read",
      fields: [
        {
          key: "owner",
          label: "Owner or organization",
          type: "string",
          required: false,
        },
        {
          key: "repo",
          label: "Repository",
          type: "string",
          required: false,
        },
        {
          key: "state",
          label: "State",
          type: "string",
          required: false,
          enumValues: ["open", "closed", "all"],
          defaultValue: "open",
        },
        {
          key: "labels",
          label: "Labels",
          type: "string_array",
          required: false,
        },
        {
          key: "since",
          label: "Updated since",
          type: "string",
          required: false,
        },
        {
          key: "limit",
          label: "Limit",
          type: "number",
          required: false,
          defaultValue: DEFAULT_LIMIT,
        },
        {
          key: "cursor",
          label: "Cursor",
          type: "string",
          required: false,
        },
      ],
      execute: listGitHubIssues,
    },
    {
      id: "query_issues",
      title: "Query GitHub issues",
      description: "Search GitHub issues using GitHub search qualifiers.",
      riskLevel: "read",
      fields: [
        {
          key: "owner",
          label: "Owner or organization",
          type: "string",
          required: false,
        },
        {
          key: "repo",
          label: "Repository",
          type: "string",
          required: false,
        },
        {
          key: "query",
          label: "Search query",
          type: "string",
          required: false,
          defaultValue: "is:issue is:open",
        },
        {
          key: "limit",
          label: "Limit",
          type: "number",
          required: false,
          defaultValue: DEFAULT_LIMIT,
        },
        {
          key: "cursor",
          label: "Cursor",
          type: "string",
          required: false,
        },
      ],
      execute: queryGitHubIssues,
    },
    {
      id: "create_issue",
      title: "Create GitHub issue",
      description: "Create an issue in a GitHub repository.",
      riskLevel: "write",
      fields: [
        {
          key: "owner",
          label: "Owner or organization",
          type: "string",
          required: false,
        },
        {
          key: "repo",
          label: "Repository",
          type: "string",
          required: true,
        },
        {
          key: "title",
          label: "Title",
          type: "string",
          required: true,
        },
        {
          key: "body",
          label: "Body",
          type: "string",
          required: false,
        },
        {
          key: "labels",
          label: "Labels",
          type: "string_array",
          required: false,
        },
        {
          key: "assignees",
          label: "Assignees",
          type: "string_array",
          required: false,
        },
        {
          key: "milestone",
          label: "Milestone number",
          type: "string",
          required: false,
        },
      ],
      execute: createGitHubIssue,
    },
  ],
};

export { plugin };
export default plugin;
