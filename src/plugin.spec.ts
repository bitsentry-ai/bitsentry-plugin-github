import {
  assertPluginManifestSafety,
  desktopCodePluginSchema,
  toPluginDescriptor,
  type DesktopCodePluginAction,
  type DesktopPluginCodeActionContext,
} from "@bitsentry/plugin-sdk";
import {
  createJsonResponse,
  createStubFetch,
  createTestActionContext,
  createTestHostContext,
  createTestOperationContext,
  createTextResponse,
} from "@bitsentry/plugin-sdk/testing";
import { afterEach, describe, expect, it, vi } from "vitest";

import plugin from "./plugin.js";

const API_BASE = "https://github.example.com/api/v3";

function createGitHubIssue(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id: 101,
    number: 42,
    title: "API deploy failed",
    body: "Deploy job failed after checkout.",
    state: "open",
    html_url: "https://github.com/bitsentry-ai/monorepo/issues/42",
    created_at: "2026-06-01T00:00:00Z",
    updated_at: "2026-06-01T00:05:00Z",
    comments: 3,
    labels: [{ name: "deploy" }],
    user: { login: "octocat" },
    ...overrides,
  };
}

function createPullRequestItem(number: number): Record<string, unknown> {
  return createGitHubIssue({
    id: 500 + number,
    number,
    title: `Review PR ${String(number)}`,
    html_url: `https://github.example.com/bitsentry-ai/monorepo/pull/${String(number)}`,
    pull_request: {
      url: `https://github.example.com/api/v3/repos/bitsentry-ai/monorepo/pulls/${String(number)}`,
    },
  });
}

function getAction(id: string): DesktopCodePluginAction {
  const match = plugin.actions.find((candidate) => candidate.id === id);
  if (match === undefined) {
    throw new Error(`Missing GitHub plugin action: ${id}`);
  }
  return match;
}

function buildContext(
  actionId: string,
  input: Record<string, unknown>,
  overrides: Partial<DesktopPluginCodeActionContext> = {},
): DesktopPluginCodeActionContext {
  return createTestActionContext({
    pluginId: plugin.id,
    actionId,
    auth: {
      accessToken: "gh-token",
      apiBase: API_BASE,
    },
    input,
    ...overrides,
  });
}

function readNextCursor(data: unknown): string | undefined {
  if (data === null || typeof data !== "object" || !("nextCursor" in data)) {
    return undefined;
  }
  const value = data.nextCursor;
  return typeof value === "string" ? value : undefined;
}

describe("GitHub plugin package", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.useRealTimers();
  });

  it("satisfies SDK manifest schema and safety checks with plain-language copy", () => {
    const parsed = desktopCodePluginSchema.parse(plugin);
    expect(parsed.referenceRepositoryPath).toBeUndefined();
    expect(getAction("create_issue").description).toBe(
      "Create an issue in a GitHub repository.",
    );
    expect(() => {
      assertPluginManifestSafety(toPluginDescriptor(plugin));
    }).not.toThrow();
  });

  it("executes list_issues through plugin code with per_page equal to limit", async () => {
    vi.stubEnv("GITHUB_ALLOWED_BASE_URLS", "github.example.com");
    const fetchStub = createStubFetch([
      createJsonResponse([createGitHubIssue()]),
    ]);
    vi.stubGlobal("fetch", fetchStub);

    const result = await getAction("list_issues").execute(
      buildContext("list_issues", {
        owner: "bitsentry-ai",
        repo: "monorepo",
        labels: ["deploy"],
        limit: 2,
        since: "2026-06-01T00:00:00Z",
      }),
    );

    expect(result).toMatchObject({
      ok: true,
      status: 200,
      summary: "Fetched 1 GitHub issues.",
      data: {
        issues: [
          {
            externalIssueId: "bitsentry-ai/monorepo#42",
            projectIdentifier: "bitsentry-ai/monorepo",
            status: "open",
            title: "API deploy failed",
          },
        ],
        hasMore: false,
      },
    });

    const firstCall = fetchStub.calls.at(0);
    expect(firstCall).toBeDefined();
    const requestUrl = new URL(firstCall!.url);
    expect(requestUrl.pathname).toBe(
      "/api/v3/repos/bitsentry-ai/monorepo/issues",
    );
    expect(requestUrl.searchParams.get("per_page")).toBe("2");
    expect(firstCall!.headers.get("authorization")).toBe("Bearer gh-token");
    expect(firstCall!.headers.get("accept")).toBe(
      "application/vnd.github+json",
    );
    expect(firstCall!.redirect).toBe("error");
  });

  it("preserves every issue across page boundaries using Link headers", async () => {
    vi.stubEnv("GITHUB_ALLOWED_BASE_URLS", "github.example.com");
    const fetchStub = createStubFetch([
      createJsonResponse(
        [
          createGitHubIssue({ id: 1, number: 1, title: "Issue 1" }),
          createGitHubIssue({ id: 2, number: 2, title: "Issue 2" }),
        ],
        200,
        {
          Link: `<${API_BASE}/repos/bitsentry-ai/monorepo/issues?per_page=2&page=2>; rel="next"`,
        },
      ),
      createJsonResponse(
        [createGitHubIssue({ id: 3, number: 3, title: "Issue 3" })],
        200,
        {
          Link: `<${API_BASE}/repos/bitsentry-ai/monorepo/issues?per_page=2&page=1>; rel="prev"`,
        },
      ),
    ]);
    vi.stubGlobal("fetch", fetchStub);

    const page1 = await getAction("list_issues").execute(
      buildContext("list_issues", {
        owner: "bitsentry-ai",
        repo: "monorepo",
        limit: 2,
      }),
    );

    expect(page1.data).toMatchObject({
      issues: [
        { externalIssueId: "bitsentry-ai/monorepo#1" },
        { externalIssueId: "bitsentry-ai/monorepo#2" },
      ],
      hasMore: true,
      nextCursor: "2",
    });

    const page2 = await getAction("list_issues").execute(
      buildContext("list_issues", {
        owner: "bitsentry-ai",
        repo: "monorepo",
        limit: 2,
        cursor: readNextCursor(page1.data),
      }),
    );

    expect(page2.data).toMatchObject({
      issues: [{ externalIssueId: "bitsentry-ai/monorepo#3" }],
      hasMore: false,
      nextCursor: undefined,
    });
    expect(
      new URL(fetchStub.calls.at(0)!.url).searchParams.get("per_page"),
    ).toBe("2");
    expect(
      new URL(fetchStub.calls.at(1)!.url).searchParams.get("per_page"),
    ).toBe("2");
  });

  it("keeps list_issues page size within the GitHub API limit", async () => {
    vi.stubEnv("GITHUB_ALLOWED_BASE_URLS", "github.example.com");
    const fetchStub = createStubFetch([
      createJsonResponse(
        Array.from({ length: 100 }, (_, index) =>
          createGitHubIssue({
            id: 1000 + index,
            number: index + 1,
            title: `Issue ${String(index + 1)}`,
          }),
        ),
        200,
        {
          Link: `<${API_BASE}/repos/bitsentry-ai/monorepo/issues?per_page=100&page=2>; rel="next"`,
        },
      ),
    ]);
    vi.stubGlobal("fetch", fetchStub);

    const result = await getAction("list_issues").execute(
      buildContext("list_issues", {
        owner: "bitsentry-ai",
        repo: "monorepo",
        limit: 100,
      }),
    );

    expect(
      new URL(fetchStub.calls.at(0)!.url).searchParams.get("per_page"),
    ).toBe("100");
    expect(result.data).toMatchObject({
      hasMore: true,
      nextCursor: "2",
    });
  });

  it("filters pull requests and pages past them without dropping overfilled issues", async () => {
    vi.stubEnv("GITHUB_ALLOWED_BASE_URLS", "github.example.com");
    const page3Items = [
      createGitHubIssue({ id: 412, number: 72, title: "Fourth issue" }),
      createGitHubIssue({ id: 413, number: 73, title: "Fifth issue" }),
      createGitHubIssue({ id: 414, number: 74, title: "Sixth issue" }),
      createGitHubIssue({ id: 415, number: 75, title: "Seventh issue" }),
    ];

    const fetchStub = createStubFetch((call) => {
      const page = new URL(call.url).searchParams.get("page");
      if (page === "1") {
        return createJsonResponse(
          [
            createGitHubIssue({ id: 400, number: 60, title: "First issue" }),
            createPullRequestItem(61),
            createPullRequestItem(62),
            createPullRequestItem(63),
            createPullRequestItem(64),
          ],
          200,
          {
            Link: `<${API_BASE}/repos/bitsentry-ai/monorepo/issues?per_page=5&page=2>; rel="next"`,
          },
        );
      }
      if (page === "2") {
        return createJsonResponse(
          [
            createGitHubIssue({ id: 406, number: 66, title: "Second issue" }),
            createGitHubIssue({ id: 407, number: 67, title: "Third issue" }),
            createPullRequestItem(68),
            createPullRequestItem(69),
            createPullRequestItem(70),
          ],
          200,
          {
            Link: `<${API_BASE}/repos/bitsentry-ai/monorepo/issues?per_page=5&page=3>; rel="next"`,
          },
        );
      }
      return createJsonResponse(page3Items, 200, {
        Link: `<${API_BASE}/repos/bitsentry-ai/monorepo/issues?per_page=5&page=2>; rel="prev"`,
      });
    });
    vi.stubGlobal("fetch", fetchStub);

    const firstBatch = await getAction("list_issues").execute(
      buildContext("list_issues", {
        owner: "bitsentry-ai",
        repo: "monorepo",
        limit: 5,
      }),
    );

    expect(firstBatch.data).toMatchObject({
      issues: [
        { externalIssueId: "bitsentry-ai/monorepo#60" },
        { externalIssueId: "bitsentry-ai/monorepo#66" },
        { externalIssueId: "bitsentry-ai/monorepo#67" },
        { externalIssueId: "bitsentry-ai/monorepo#72" },
        { externalIssueId: "bitsentry-ai/monorepo#73" },
      ],
      hasMore: true,
    });
    const nextCursor = readNextCursor(firstBatch.data);
    expect(nextCursor).toBeDefined();

    const secondBatch = await getAction("list_issues").execute(
      buildContext("list_issues", {
        owner: "bitsentry-ai",
        repo: "monorepo",
        limit: 5,
        cursor: nextCursor,
      }),
    );

    expect(secondBatch.data).toMatchObject({
      issues: [
        { externalIssueId: "bitsentry-ai/monorepo#74" },
        { externalIssueId: "bitsentry-ai/monorepo#75" },
      ],
      hasMore: false,
      nextCursor: undefined,
    });
  });

  it("tracks independent per-repo cursors across multi-repo pagination without skipping pages", async () => {
    vi.stubEnv("GITHUB_ALLOWED_BASE_URLS", "github.example.com");
    const fetchStub = createStubFetch((call) => {
      const url = new URL(call.url);
      const page = url.searchParams.get("page");
      if (url.pathname.endsWith("/repo-a/issues")) {
        if (page === "1") {
          return createJsonResponse(
            [createPullRequestItem(1), createPullRequestItem(2)],
            200,
            {
              Link: `<${API_BASE}/repos/bitsentry-ai/repo-a/issues?per_page=2&page=2>; rel="next"`,
            },
          );
        }
        if (page === "2") {
          return createJsonResponse(
            [
              createGitHubIssue({ id: 10, number: 10, title: "A10" }),
              createGitHubIssue({ id: 11, number: 11, title: "A11" }),
            ],
            200,
            {
              Link: `<${API_BASE}/repos/bitsentry-ai/repo-a/issues?per_page=2&page=3>; rel="next"`,
            },
          );
        }
        return createJsonResponse([
          createGitHubIssue({ id: 12, number: 12, title: "A12" }),
        ]);
      }

      if (page === "1") {
        return createJsonResponse(
          [
            createGitHubIssue({ id: 20, number: 20, title: "B20" }),
            createGitHubIssue({ id: 21, number: 21, title: "B21" }),
          ],
          200,
          {
            Link: `<${API_BASE}/repos/bitsentry-ai/repo-b/issues?per_page=2&page=2>; rel="next"`,
          },
        );
      }
      if (page === "2") {
        return createJsonResponse(
          [
            createGitHubIssue({ id: 22, number: 22, title: "B22" }),
            createGitHubIssue({ id: 23, number: 23, title: "B23" }),
          ],
          200,
          {
            Link: `<${API_BASE}/repos/bitsentry-ai/repo-b/issues?per_page=2&page=3>; rel="next"`,
          },
        );
      }
      return createJsonResponse([
        createGitHubIssue({ id: 24, number: 24, title: "B24" }),
      ]);
    });
    vi.stubGlobal("fetch", fetchStub);

    const batch1 = await getAction("list_issues").execute(
      buildContext("list_issues", {
        owner: "bitsentry-ai",
        projectIds: ["repo-a", "repo-b"],
        limit: 2,
      }),
    );

    expect(batch1.data).toMatchObject({
      issues: [
        { externalIssueId: "bitsentry-ai/repo-a#10" },
        { externalIssueId: "bitsentry-ai/repo-a#11" },
        { externalIssueId: "bitsentry-ai/repo-b#20" },
        { externalIssueId: "bitsentry-ai/repo-b#21" },
      ],
      hasMore: true,
    });

    const batch2 = await getAction("list_issues").execute(
      buildContext("list_issues", {
        owner: "bitsentry-ai",
        projectIds: ["repo-a", "repo-b"],
        limit: 2,
        cursor: readNextCursor(batch1.data),
      }),
    );

    expect(batch2.data).toMatchObject({
      issues: [
        { externalIssueId: "bitsentry-ai/repo-a#12" },
        { externalIssueId: "bitsentry-ai/repo-b#22" },
        { externalIssueId: "bitsentry-ai/repo-b#23" },
      ],
      hasMore: true,
    });

    const callsBeforeBatch3 = fetchStub.calls.length;
    const batch3 = await getAction("list_issues").execute(
      buildContext("list_issues", {
        owner: "bitsentry-ai",
        projectIds: ["repo-a", "repo-b"],
        limit: 2,
        cursor: readNextCursor(batch2.data),
      }),
    );

    expect(batch3.data).toMatchObject({
      issues: [{ externalIssueId: "bitsentry-ai/repo-b#24" }],
      hasMore: false,
      nextCursor: undefined,
    });
    const batch3Urls = fetchStub.calls
      .slice(callsBeforeBatch3)
      .map((call) => new URL(call.url).pathname);
    expect(batch3Urls).toEqual(["/api/v3/repos/bitsentry-ai/repo-b/issues"]);
  });

  it("defaults query_issues empty or wildcard query to is:issue is:open and validates owner and repo", async () => {
    vi.stubEnv("GITHUB_ALLOWED_BASE_URLS", "github.example.com");
    const fetchStub = createStubFetch([
      createJsonResponse({
        total_count: 1,
        items: [createGitHubIssue({ number: 88, title: "Open alert" })],
      }),
      createJsonResponse({
        total_count: 1,
        items: [createGitHubIssue({ number: 89, title: "Wildcard alert" })],
      }),
    ]);
    vi.stubGlobal("fetch", fetchStub);

    const emptyResult = await getAction("query_issues").execute(
      buildContext("query_issues", {
        owner: "bitsentry-ai",
        repo: "monorepo",
      }),
    );
    const wildcardResult = await getAction("query_issues").execute(
      buildContext("query_issues", {
        owner: "bitsentry-ai",
        repo: "monorepo",
        query: "*",
      }),
    );

    expect(emptyResult.ok).toBe(true);
    expect(wildcardResult.ok).toBe(true);
    expect(new URL(fetchStub.calls.at(0)!.url).searchParams.get("q")).toBe(
      "repo:bitsentry-ai/monorepo is:issue is:open",
    );
    expect(new URL(fetchStub.calls.at(1)!.url).searchParams.get("q")).toBe(
      "repo:bitsentry-ai/monorepo is:issue is:open",
    );

    await expect(
      getAction("query_issues").execute(
        buildContext("query_issues", {
          owner: "bitsentry-ai is:pr",
          repo: "monorepo",
        }),
      ),
    ).rejects.toThrow("Invalid GitHub owner");

    await expect(
      getAction("query_issues").execute(
        buildContext("query_issues", {
          owner: "bitsentry-ai",
          repo: "monorepo org:victim",
        }),
      ),
    ).rejects.toThrow("Invalid GitHub repository");

    await expect(
      getAction("list_issues").execute(
        buildContext("list_issues", {
          owner: "bitsentry-ai",
          repo: "..",
        }),
      ),
    ).rejects.toThrow("Invalid GitHub repository");

    expect(fetchStub.calls).toHaveLength(2);
  });

  it("retries GET on 429 with Retry-After and on 503 with backoff, but never retries create_issue", async () => {
    vi.stubEnv("GITHUB_ALLOWED_BASE_URLS", "github.example.com");
    const fetchStub = createStubFetch([
      createJsonResponse({ message: "Too many requests" }, 429, {
        "Retry-After": "0",
      }),
      createTextResponse("Service Unavailable", 503),
      createJsonResponse([createGitHubIssue({ number: 91 })]),
      createJsonResponse({ message: "Internal Server Error" }, 500),
    ]);
    vi.stubGlobal("fetch", fetchStub);

    const listResult = await getAction("list_issues").execute(
      buildContext("list_issues", {
        owner: "bitsentry-ai",
        repo: "monorepo",
        limit: 5,
      }),
    );

    expect(listResult.data).toMatchObject({
      issues: [{ externalIssueId: "bitsentry-ai/monorepo#91" }],
    });
    expect(fetchStub.calls).toHaveLength(3);

    await expect(
      getAction("create_issue").execute(
        buildContext("create_issue", {
          owner: "bitsentry-ai",
          repo: "monorepo",
          title: "Do not duplicate this issue",
        }),
      ),
    ).rejects.toThrow("GitHub API 500: Internal Server Error");

    expect(fetchStub.calls).toHaveLength(4);
    expect(fetchStub.calls.at(3)!.method).toBe("POST");
  });

  it("creates an issue with a plain-language summary and requires explicit repo", async () => {
    vi.stubEnv("GITHUB_ALLOWED_BASE_URLS", "github.example.com");
    const fetchStub = createStubFetch([
      createJsonResponse(
        createGitHubIssue({ number: 99, title: "Investigate timeout" }),
        201,
      ),
    ]);
    vi.stubGlobal("fetch", fetchStub);

    await expect(
      getAction("create_issue").execute(
        buildContext(
          "create_issue",
          {
            owner: "bitsentry-ai",
            title: "Missing repo",
          },
          {
            auth: {
              accessToken: "gh-token",
              apiBase: API_BASE,
              repos: ["monorepo"],
            },
          },
        ),
      ),
    ).rejects.toThrow("GitHub repository is required to create an issue.");
    expect(fetchStub.calls).toHaveLength(0);

    const created = await getAction("create_issue").execute(
      buildContext("create_issue", {
        owner: "bitsentry-ai",
        repo: "monorepo",
        title: "Investigate timeout",
        body: "Observed 504 on EU edge.",
        labels: ["incident"],
        assignees: ["octocat"],
        milestone: "3",
      }),
    );

    expect(created).toMatchObject({
      ok: true,
      status: 201,
      summary: "Created GitHub issue bitsentry-ai/monorepo#99.",
    });
  });

  it("distinguishes secondary rate limit, primary rate limit, and permission denied on 403", async () => {
    vi.stubEnv("GITHUB_ALLOWED_BASE_URLS", "github.example.com");
    const fetchStub = createStubFetch([
      createJsonResponse(
        { message: "You have exceeded a secondary rate limit." },
        403,
        { "Retry-After": "60" },
      ),
      createJsonResponse({ message: "API rate limit exceeded" }, 403, {
        "X-RateLimit-Remaining": "0",
        "X-RateLimit-Reset": "1700000000",
      }),
      createJsonResponse(
        { message: "Resource not accessible by integration" },
        403,
      ),
    ]);
    vi.stubGlobal("fetch", fetchStub);

    await expect(
      getAction("list_issues").execute(
        buildContext("list_issues", {
          owner: "bitsentry-ai",
          repo: "monorepo",
        }),
      ),
    ).rejects.toThrow(
      "GitHub API 403 (secondary rate limit): You have exceeded a secondary rate limit. (Retry-After: 60)",
    );

    await expect(
      getAction("list_issues").execute(
        buildContext("list_issues", {
          owner: "bitsentry-ai",
          repo: "monorepo",
        }),
      ),
    ).rejects.toThrow(
      "GitHub API 403 (rate limit exceeded): API rate limit exceeded Resets at 2023-11-14T22:13:20.000Z.",
    );

    await expect(
      getAction("list_issues").execute(
        buildContext("list_issues", {
          owner: "bitsentry-ai",
          repo: "monorepo",
        }),
      ),
    ).rejects.toThrow(
      "GitHub API 403 (permission denied): Resource not accessible by integration",
    );
  });

  it("rejects malformed JSON on 200 and caps HTML 502 error bodies without leaking tokens", async () => {
    vi.stubEnv("GITHUB_ALLOWED_BASE_URLS", "github.example.com");
    const hugeHtml = `<html><body><h1>502 Bad Gateway</h1><p>secret=gh-token-secret-value</p><p>${"x".repeat(2000)}</p></body></html>`;
    const fetchStub = createStubFetch([
      createTextResponse("<html><body>Proxy login</body></html>", 200, {
        "content-type": "text/html",
      }),
      createTextResponse("{not-valid-json", 200, {
        "content-type": "application/json",
      }),
      createTextResponse(hugeHtml, 502, { "content-type": "text/html" }),
      createTextResponse(hugeHtml, 502, { "content-type": "text/html" }),
      createTextResponse(hugeHtml, 502, { "content-type": "text/html" }),
    ]);
    vi.stubGlobal("fetch", fetchStub);

    await expect(
      getAction("list_issues").execute(
        buildContext("list_issues", {
          owner: "bitsentry-ai",
          repo: "monorepo",
        }),
      ),
    ).rejects.toThrow("GitHub API response returned HTML instead of JSON.");

    await expect(
      getAction("list_issues").execute(
        buildContext("list_issues", {
          owner: "bitsentry-ai",
          repo: "monorepo",
        }),
      ),
    ).rejects.toThrow("GitHub API response returned invalid JSON.");

    let caughtMessage = "";
    try {
      await getAction("list_issues").execute(
        buildContext(
          "list_issues",
          { owner: "bitsentry-ai", repo: "monorepo" },
          {
            auth: {
              accessToken: "gh-token-secret-value",
              apiBase: API_BASE,
            },
          },
        ),
      );
    } catch (error) {
      caughtMessage = error instanceof Error ? error.message : String(error);
    }

    expect(caughtMessage).toContain("GitHub API 502:");
    expect(caughtMessage).toContain("[REDACTED]");
    expect(caughtMessage).not.toContain("gh-token-secret-value");
    expect(caughtMessage.length).toBeLessThan(320);
  });

  it("rejects unexpected response shapes instead of silently returning empty lists", async () => {
    vi.stubEnv("GITHUB_ALLOWED_BASE_URLS", "github.example.com");
    const fetchStub = createStubFetch([
      createJsonResponse({ unexpected: true }),
      createJsonResponse({ items: "not-an-array" }),
      createJsonResponse({ login: "not-an-array" }),
    ]);
    vi.stubGlobal("fetch", fetchStub);

    await expect(
      getAction("list_issues").execute(
        buildContext("list_issues", {
          owner: "bitsentry-ai",
          repo: "monorepo",
        }),
      ),
    ).rejects.toThrow("unexpected response shape for issues list");

    await expect(
      getAction("query_issues").execute(
        buildContext("query_issues", {
          owner: "bitsentry-ai",
          repo: "monorepo",
        }),
      ),
    ).rejects.toThrow("unexpected response shape for issue search items");

    await expect(
      getAction("list_organizations").execute(
        buildContext("list_organizations", {}),
      ),
    ).rejects.toThrow("unexpected response shape for organizations list");
  });

  it("paginates organizations and repositories beyond 100 items via Link headers and falls back to user repos on 404", async () => {
    vi.stubEnv("GITHUB_ALLOWED_BASE_URLS", "github.example.com");
    const fetchStub = createStubFetch([
      createJsonResponse(
        Array.from({ length: 100 }, (_, index) => ({
          id: index + 1,
          login: `org-${String(index + 1)}`,
          name: `Org ${String(index + 1)}`,
        })),
        200,
        {
          Link: `<${API_BASE}/user/orgs?per_page=100&page=2>; rel="next"`,
        },
      ),
      createJsonResponse([{ id: 101, login: "org-101", name: "Org 101" }]),
      createJsonResponse({ message: "Not Found" }, 404),
      createJsonResponse(
        Array.from({ length: 100 }, (_, index) => ({
          name: `repo-${String(index + 1)}`,
          full_name: `octocat/repo-${String(index + 1)}`,
          owner: { login: "octocat" },
        })),
        200,
        {
          Link: `<${API_BASE}/users/octocat/repos?type=all&per_page=100&page=2>; rel="next"`,
        },
      ),
      createJsonResponse([
        {
          name: "repo-101",
          full_name: "octocat/repo-101",
          owner: { login: "octocat" },
        },
      ]),
    ]);
    vi.stubGlobal("fetch", fetchStub);

    const orgsResult = await getAction("list_organizations").execute(
      buildContext("list_organizations", {}),
    );
    expect(orgsResult).toMatchObject({
      ok: true,
      summary: "Fetched 101 GitHub organizations.",
    });
    expect(Array.isArray(orgsResult.data) ? orgsResult.data : []).toHaveLength(
      101,
    );

    const reposResult = await getAction("list_projects").execute(
      buildContext("list_projects", { orgSlug: "octocat" }),
    );
    expect(reposResult).toMatchObject({
      ok: true,
      summary: "Fetched 101 GitHub repositories.",
    });
    expect(
      Array.isArray(reposResult.data) ? reposResult.data : [],
    ).toHaveLength(101);
  });

  it("rejects cross-origin pagination Link headers", async () => {
    vi.stubEnv("GITHUB_ALLOWED_BASE_URLS", "github.example.com");
    const fetchStub = createStubFetch([
      createJsonResponse([{ id: 1, login: "org-1", name: "Org 1" }], 200, {
        Link: '<https://evil.example.com/user/orgs?page=2>; rel="next"',
      }),
    ]);
    vi.stubGlobal("fetch", fetchStub);

    await expect(
      getAction("list_organizations").execute(
        buildContext("list_organizations", {}),
      ),
    ).rejects.toThrow("unexpected origin");
  });

  it("aborts in-flight requests when cancelled and fails when deadline expires", async () => {
    vi.stubEnv("GITHUB_ALLOWED_BASE_URLS", "github.example.com");
    const controller = new AbortController();
    let requestSignal: AbortSignal | null | undefined;
    const abortStub = createStubFetch((call) => {
      requestSignal = call.signal;
      return new Promise<Response>((_resolve, reject) => {
        call.signal?.addEventListener(
          "abort",
          () => {
            reject(new DOMException("Aborted", "AbortError"));
          },
          { once: true },
        );
      });
    });
    vi.stubGlobal("fetch", abortStub);

    const pending = getAction("list_issues").execute(
      buildContext(
        "list_issues",
        { owner: "bitsentry-ai", repo: "monorepo" },
        {
          operation: createTestOperationContext({ signal: controller.signal }),
        },
      ),
    );

    await vi.waitFor(() => {
      expect(requestSignal).toBeDefined();
    });
    controller.abort();

    await expect(pending).rejects.toThrow("HTTP request was cancelled.");
    expect(requestSignal?.aborted).toBe(true);

    const timeoutStub = createStubFetch([{ delayMs: 250, json: [] }]);
    vi.stubGlobal("fetch", timeoutStub);

    await expect(
      getAction("list_issues").execute(
        buildContext(
          "list_issues",
          { owner: "bitsentry-ai", repo: "monorepo" },
          { operation: createTestOperationContext({ timeoutMs: 25 }) },
        ),
      ),
    ).rejects.toThrow("HTTP request timed out.");
  });

  it("rejects non-HTTPS and unallowlisted GitHub API bases before sending bearer credentials", async () => {
    const fetchStub = createStubFetch([]);
    vi.stubGlobal("fetch", fetchStub);

    await expect(
      getAction("list_issues").execute(
        buildContext(
          "list_issues",
          { owner: "bitsentry-ai", repo: "monorepo" },
          {
            auth: {
              accessToken: "gh-token",
              apiBase: "http://github.example.com/api/v3",
            },
          },
        ),
      ),
    ).rejects.toThrow("GitHub API base URL must use https://");

    await expect(
      getAction("list_issues").execute(
        buildContext(
          "list_issues",
          { owner: "bitsentry-ai", repo: "monorepo" },
          {
            auth: {
              accessToken: "gh-token",
              apiBase: "https://evil.example.com/api/v3",
            },
          },
        ),
      ),
    ).rejects.toThrow(
      'GitHub API base URL "evil.example.com" is not in the allowlist',
    );

    expect(fetchStub.calls).toHaveLength(0);
  });

  it("keeps setup and auth mapping inside plugin code", async () => {
    const host = createTestHostContext();
    const persisted = await plugin.dataSource?.resolveSetup?.({
      pluginId: plugin.id,
      setupValues: {
        accessToken: "gh-token",
        owner: "bitsentry-ai",
        repos: ["monorepo", "runbooks"],
        apiBase: API_BASE,
      },
      host,
    });

    expect(persisted).toEqual({
      accessTokenRef: "gh-token",
      configuration: {
        orgSlug: "bitsentry-ai",
        projectIds: ["monorepo", "runbooks"],
        baseUrl: API_BASE,
      },
    });

    expect(
      await plugin.dataSource?.buildProbeAuth?.({
        pluginId: plugin.id,
        persistedSetup: persisted!,
        host,
      }),
    ).toEqual({
      accessToken: "gh-token",
      orgSlug: "bitsentry-ai",
      projectIds: ["monorepo", "runbooks"],
      repos: ["monorepo", "runbooks"],
      baseUrl: API_BASE,
    });
  });

  it("tracks per-repo cursors for query_issues and skips exhausted repos", async () => {
    vi.stubEnv("GITHUB_ALLOWED_BASE_URLS", "github.example.com");
    const fetchStub = createStubFetch((call) => {
      const url = new URL(call.url);
      const query = url.searchParams.get("q") ?? "";
      const page = url.searchParams.get("page");
      if (query.includes("repo:bitsentry-ai/repo-a")) {
        return createJsonResponse({
          total_count: 1,
          items: [createGitHubIssue({ id: 1, number: 1, title: "A1" })],
        });
      }
      if (page === "1") {
        return createJsonResponse(
          {
            total_count: 2,
            items: [createGitHubIssue({ id: 2, number: 2, title: "B1" })],
          },
          200,
          {
            Link: `<${API_BASE}/search/issues?q=repo%3Abitsentry-ai%2Frepo-b&per_page=1&page=2>; rel="next"`,
          },
        );
      }
      return createJsonResponse({
        total_count: 2,
        items: [createGitHubIssue({ id: 3, number: 3, title: "B2" })],
      });
    });
    vi.stubGlobal("fetch", fetchStub);

    const page1 = await getAction("query_issues").execute(
      buildContext("query_issues", {
        owner: "bitsentry-ai",
        projectIds: ["repo-a", "repo-b"],
        limit: 1,
      }),
    );

    expect(page1.data).toMatchObject({
      issues: [
        { externalIssueId: "bitsentry-ai/repo-a#1" },
        { externalIssueId: "bitsentry-ai/repo-b#2" },
      ],
      hasMore: true,
    });

    const callsBeforePage2 = fetchStub.calls.length;
    const page2 = await getAction("query_issues").execute(
      buildContext("query_issues", {
        owner: "bitsentry-ai",
        projectIds: ["repo-a", "repo-b"],
        limit: 1,
        cursor: readNextCursor(page1.data),
      }),
    );

    expect(page2.data).toMatchObject({
      issues: [{ externalIssueId: "bitsentry-ai/repo-b#3" }],
      hasMore: false,
      nextCursor: undefined,
    });
    expect(fetchStub.calls.slice(callsBeforePage2)).toHaveLength(1);
    expect(
      new URL(fetchStub.calls.at(callsBeforePage2)!.url).searchParams.get("q"),
    ).toContain("repo:bitsentry-ai/repo-b");
  });

  it("falls back to baseUrl when apiBase is empty and rejects malformed cursors", async () => {
    vi.stubEnv("GITHUB_ALLOWED_BASE_URLS", "github.example.com");
    const fetchStub = createStubFetch([
      createJsonResponse([createGitHubIssue({ number: 55 })]),
    ]);
    vi.stubGlobal("fetch", fetchStub);

    const result = await getAction("list_issues").execute(
      buildContext(
        "list_issues",
        { owner: "bitsentry-ai", repo: "monorepo" },
        {
          auth: {
            accessToken: "gh-token",
            apiBase: "",
            baseUrl: API_BASE,
          },
        },
      ),
    );
    expect(result.ok).toBe(true);

    await expect(
      getAction("list_issues").execute(
        buildContext("list_issues", {
          owner: "bitsentry-ai",
          repo: "monorepo",
          cursor: "not-a-valid-cursor",
        }),
      ),
    ).rejects.toThrow("GitHub pagination cursor is invalid.");
    expect(fetchStub.calls).toHaveLength(1);
  });
});
