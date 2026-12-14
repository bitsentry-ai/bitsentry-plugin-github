import type {
  DesktopCodePlugin,
  DesktopPluginPersistedDataSourceSetup,
  DesktopPluginResolveDataSourceSetupContext,
} from "@bitsentry/plugin-sdk";
import * as p from "@bitsentry/plugin-sdk/parsers";
import {
  createDataSourceAuthBuilders,
  pluginField,
} from "@bitsentry/plugin-sdk/runtime";

import * as gh from "./github-client.js";

const OWNER_FIELD = pluginField("owner", "Owner or organization");
const REPO_FIELD = pluginField("repo", "Repository");
const LABELS_FIELD = pluginField("labels", "Labels", { type: "string_array" });
const LIMIT_FIELD = pluginField("limit", "Limit", {
  type: "number",
  defaultValue: gh.DEFAULT_LIMIT,
});
const CURSOR_FIELD = pluginField("cursor", "Cursor");

function setupField(
  key: string,
  label: string,
  control: "text" | "password" | "multiline_list",
  extra?: { required?: boolean; placeholder?: string; description?: string },
) {
  return { key, label, required: true, control, ...extra };
}

function resolveGitHubSetup(
  context: DesktopPluginResolveDataSourceSetupContext,
): DesktopPluginPersistedDataSourceSetup {
  const v = p.readRecord(context.setupValues);
  const configuration: Record<string, unknown> = {};
  const owner = p.readOptionalString(v.owner);
  const repos = p.readDelimitedStringArray(v.repos);
  const apiBase = p.readOptionalString(v.apiBase);
  if (owner !== undefined) configuration.orgSlug = owner;
  if (repos.length > 0) configuration.projectIds = repos;
  if (apiBase !== undefined) configuration.baseUrl = apiBase;
  return { accessTokenRef: p.readOptionalString(v.accessToken), configuration };
}

const dataSourceAuthBuilders = createDataSourceAuthBuilders((tokenRef, cfg) => {
  const config = p.readRecord(cfg);
  const auth: Record<string, unknown> = { ...config };
  const token = p.readOptionalString(tokenRef);
  if (token !== undefined) auth.accessToken = token;
  if (Array.isArray(config.projectIds)) auth.repos = config.projectIds;
  return auth;
});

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
        setupField("accessToken", "GitHub token", "password", {
          description:
            "Personal access token or fine-grained token for GitHub.",
        }),
        setupField("owner", "Owner or organization", "text", {
          placeholder: "bitsentry-ai",
        }),
        setupField("repos", "Repositories", "multiline_list", {
          placeholder: "monorepo\nrunbooks",
          description: "Repository names to ingest issues from.",
        }),
        setupField("apiBase", "GitHub API base URL", "text", {
          placeholder: gh.GITHUB_API_BASE,
          required: false,
        }),
      ],
    },
  },
  dataSource: {
    resolveSetup: resolveGitHubSetup,
    ...dataSourceAuthBuilders,
  },
  auth: {
    fields: [
      pluginField("accessToken", "GitHub token", { secret: true }),
      pluginField("apiBase", "GitHub API base URL", {
        defaultValue: gh.GITHUB_API_BASE,
      }),
    ],
  },
  actions: [
    {
      id: "list_organizations",
      title: "List GitHub organizations",
      description: "List organizations visible to the GitHub token.",
      riskLevel: "read",
      fields: [],
      execute: gh.listGitHubOrganizations,
    },
    {
      id: "list_projects",
      title: "List GitHub repositories",
      description: "List repositories for a GitHub organization.",
      riskLevel: "read",
      fields: [
        pluginField("orgSlug", "Owner or organization", { required: true }),
      ],
      execute: gh.listGitHubProjects,
    },
    {
      id: "list_issues",
      title: "List GitHub issues",
      description: "Retrieve issues for one or more repositories.",
      riskLevel: "read",
      fields: [
        OWNER_FIELD,
        REPO_FIELD,
        pluginField("state", "State", {
          enumValues: ["open", "closed", "all"],
          defaultValue: "open",
        }),
        LABELS_FIELD,
        pluginField("since", "Updated since"),
        LIMIT_FIELD,
        CURSOR_FIELD,
      ],
      execute: gh.listGitHubIssues,
    },
    {
      id: "query_issues",
      title: "Query GitHub issues",
      description: "Search GitHub issues using GitHub search qualifiers.",
      riskLevel: "read",
      fields: [
        OWNER_FIELD,
        REPO_FIELD,
        pluginField("query", "Search query", {
          defaultValue: gh.DEFAULT_SEARCH_QUERY,
        }),
        LIMIT_FIELD,
        CURSOR_FIELD,
      ],
      execute: gh.queryGitHubIssues,
    },
    {
      id: "create_issue",
      title: "Create GitHub issue",
      description: "Create an issue in a GitHub repository.",
      riskLevel: "write",
      fields: [
        OWNER_FIELD,
        pluginField("repo", "Repository", { required: true }),
        pluginField("title", "Title", { required: true }),
        pluginField("body", "Body"),
        LABELS_FIELD,
        pluginField("assignees", "Assignees", { type: "string_array" }),
        pluginField("milestone", "Milestone number"),
      ],
      execute: gh.createGitHubIssue,
    },
  ],
};

export { plugin };
export default plugin;
