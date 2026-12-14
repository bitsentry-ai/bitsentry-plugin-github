import {
  isPlainRecord,
  readOptionalRecord,
  readOptionalString,
  readRecord,
  readString,
} from "@bitsentry/plugin-sdk/parsers";

import {
  readDelimitedStringArray,
  readScalarString,
  validateGitHubOwner,
  validateGitHubRepo,
} from "./github-validation.js";

const DEFAULT_SEARCH_QUERY = "is:issue is:open";
const ALLOWED_ISSUE_STATES = new Set(["open", "closed", "all"]);
const REPOSITORY_URL_PATTERN = /\/repos\/([^/]+)\/([^/]+)$/;

export type NormalizedGitHubIssue = {
  id: string;
  externalIssueId: string;
  externalShortId: string;
  title: string;
  message: string;
  status: string;
  state: string;
  level: string;
  type: string;
  platform: string;
  projectIdentifier: string;
  createdAt: string;
  updatedAt: string;
  lastSeen: string;
  eventCount: number;
  url: string;
  tags: { key: string; value: string }[];
  metadata: {
    owner: string;
    repo: string;
    number: string;
    htmlUrl: string;
    labels: string[];
    user: string;
  };
};

export type NormalizedGitHubRepository = {
  id: string;
  slug: string;
  name: string;
  organizationId: string;
};

export type NormalizedGitHubOrganization = {
  slug: string;
  name: string;
};

export type SearchIssuesResponse = {
  items: Record<string, unknown>[];
  totalCount: number | undefined;
};

export function assertRecordArray(
  value: unknown,
  resourceLabel: string,
): Record<string, unknown>[] {
  if (!Array.isArray(value)) {
    throw new Error(
      `GitHub API returned an unexpected response shape for ${resourceLabel} (expected an array).`,
    );
  }

  const records: Record<string, unknown>[] = [];
  for (const item of value) {
    if (!isPlainRecord(item)) {
      throw new Error(
        `GitHub API returned an unexpected item shape in ${resourceLabel} (expected an object).`,
      );
    }
    records.push(item);
  }

  return records;
}

export function assertSearchIssuesResponse(
  value: unknown,
): SearchIssuesResponse {
  if (!isPlainRecord(value)) {
    throw new Error(
      "GitHub API returned an unexpected response shape for issue search (expected an object).",
    );
  }

  const items = assertRecordArray(value.items, "issue search items");
  let totalCount: number | undefined;
  if (
    typeof value.total_count === "number" &&
    Number.isInteger(value.total_count) &&
    value.total_count >= 0
  ) {
    totalCount = value.total_count;
  }

  return { items, totalCount };
}

export function assertPlainRecordResponse(
  value: unknown,
  resourceLabel: string,
): Record<string, unknown> {
  if (!isPlainRecord(value)) {
    throw new Error(
      `GitHub API returned an unexpected response shape for ${resourceLabel} (expected an object).`,
    );
  }

  return value;
}

export function isGitHubPullRequestIssue(
  issue: Record<string, unknown>,
): boolean {
  const pullRequest = readOptionalRecord(issue.pull_request);
  return pullRequest !== undefined && pullRequest.url !== undefined;
}

function readIssueLabels(rawLabels: unknown): string[] {
  if (!Array.isArray(rawLabels)) {
    return [];
  }

  const labels: string[] = [];
  for (const label of rawLabels) {
    const name = readOptionalString(readRecord(label).name);
    if (name !== undefined) {
      labels.push(name);
    }
  }
  return labels;
}

export function resolveIssueRepositoryIdentity(
  fallbackOwner: string,
  fallbackRepo: string,
  record: Record<string, unknown>,
): { owner: string; repo: string } {
  const repositoryUrl = readOptionalString(record.repository_url);
  if (repositoryUrl === undefined) {
    return { owner: fallbackOwner, repo: fallbackRepo };
  }

  try {
    const pathname = new URL(repositoryUrl).pathname.replace(/\/+$/, "");
    const match = REPOSITORY_URL_PATTERN.exec(pathname);
    const parsedOwner = match?.at(1);
    const parsedRepo = match?.at(2);
    if (parsedOwner !== undefined && parsedRepo !== undefined) {
      return {
        owner: decodeURIComponent(parsedOwner),
        repo: decodeURIComponent(parsedRepo),
      };
    }
  } catch {
    return { owner: fallbackOwner, repo: fallbackRepo };
  }

  return { owner: fallbackOwner, repo: fallbackRepo };
}

export function normalizeGitHubIssue(
  owner: string,
  repo: string,
  record: Record<string, unknown>,
): NormalizedGitHubIssue {
  const number = readScalarString(record.number);
  const htmlUrl = readString(record.html_url);
  const commentCount = Number(record.comments);
  const labels = readIssueLabels(record.labels);
  const isPullRequest = isGitHubPullRequestIssue(record);
  const state = readString(record.state, "open");
  const createdAt = readString(record.created_at);
  const updatedAt = readString(record.updated_at);
  const externalIssueId = `${owner}/${repo}#${number}`;

  return {
    id: externalIssueId,
    externalIssueId,
    externalShortId: `#${number}`,
    title: readString(record.title, "Untitled GitHub issue"),
    message: readString(record.body),
    status: state,
    state,
    level: state === "open" ? "error" : "info",
    type: isPullRequest ? "pull_request" : "issue",
    platform: "github",
    projectIdentifier: `${owner}/${repo}`,
    createdAt,
    updatedAt,
    lastSeen: updatedAt.length > 0 ? updatedAt : createdAt,
    eventCount: Number.isFinite(commentCount) ? commentCount + 1 : 1,
    url: htmlUrl,
    tags: labels.map((label) => ({ key: "label", value: label })),
    metadata: {
      owner,
      repo,
      number,
      htmlUrl,
      labels,
      user: readString(readRecord(record.user).login),
    },
  };
}

export function normalizeRepository(
  repo: Record<string, unknown>,
): NormalizedGitHubRepository {
  const owner = readRecord(repo.owner);
  const name = readOptionalString(repo.name);
  if (name === undefined) {
    throw new Error(
      "GitHub API returned a repository record without a valid name.",
    );
  }
  const fullName = readString(repo.full_name, name);

  return {
    id: fullName,
    slug: name,
    name: fullName,
    organizationId: readString(owner.login),
  };
}

export function normalizeOrganization(
  org: Record<string, unknown>,
): NormalizedGitHubOrganization {
  const slug = readScalarString(org.login, readScalarString(org.id));
  if (slug.length === 0) {
    throw new Error(
      "GitHub API returned an organization record without a valid login.",
    );
  }

  return {
    slug,
    name: readString(org.name, slug),
  };
}

export function buildIssueParams(
  input: Record<string, unknown>,
  perPage: number,
  page: number,
): Record<string, string | undefined> {
  const labels = readDelimitedStringArray(input.labels).join(",");
  const rawState = readString(input.state, "open");
  const state = ALLOWED_ISSUE_STATES.has(rawState) ? rawState : "open";

  return {
    state,
    sort: readString(input.sort, "updated"),
    direction: readString(input.direction, "desc"),
    labels: labels.length > 0 ? labels : undefined,
    since: readOptionalString(input.since),
    per_page: String(perPage),
    page: String(page),
  };
}

export function buildSearchQuery(
  input: Record<string, unknown>,
  owner: string,
  repo: string,
): string {
  const validOwner = validateGitHubOwner(owner);
  const validRepo = validateGitHubRepo(repo);
  const query = readString(input.query);
  let normalizedQuery = query;
  if (query.length === 0 || query === "*") {
    normalizedQuery = DEFAULT_SEARCH_QUERY;
  }

  return `repo:${validOwner}/${validRepo} ${normalizedQuery}`;
}

export function buildCreateIssueBody(
  input: Record<string, unknown>,
): Record<string, unknown> {
  const title = readOptionalString(input.title);
  if (title === undefined) {
    throw new Error("GitHub issue title is required.");
  }

  const body: Record<string, unknown> = { title };
  const description = readOptionalString(input.body);
  if (description !== undefined) {
    body.body = description;
  }

  const labels = readDelimitedStringArray(input.labels);
  if (labels.length > 0) {
    body.labels = labels;
  }

  const assignees = readDelimitedStringArray(input.assignees);
  if (assignees.length > 0) {
    body.assignees = assignees;
  }

  const milestoneText = readScalarString(input.milestone);
  if (milestoneText.length > 0) {
    const numericMilestone = Number(milestoneText);
    if (!Number.isInteger(numericMilestone) || numericMilestone < 1) {
      throw new Error("GitHub issue milestone must be a positive integer.");
    }
    body.milestone = numericMilestone;
  }

  return body;
}
