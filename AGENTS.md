# GitHub plugin

`@bitsentry/plugin-github` reads GitHub repositories and issues and can create issues. Its action ids, field keys and result fields are a contract with hosts and saved runbooks: add, never rename.

## Hard stops

- `create_issue` is the only write and opens a real issue. Never run it, or any action, against a real GitHub account unless asked. Tests in `src/plugin.spec.ts` stub `fetch`.
- Hosts gate writes on `riskLevel`, so any action that changes GitHub must be `write`.
- Keep `accessToken` out of logs, errors and action results; only the setup hook hands it to the host.
- Requests go only over HTTPS to `api.github.com` or a host in `GITHUB_ALLOWED_BASE_URLS`, with redirects refused.
- GitHub's issues endpoint also returns pull requests; `list_issues` filters them out. Keep that filter.

## Verify

CI (`ci.yml`, `knip.yml`):

```sh
pnpm install --frozen-lockfile && pnpm run format && pnpm run lint && pnpm run typecheck && pnpm test && pnpm run build && pnpm pack --dry-run && pnpm knip
```

## Commits and PRs

- `change-guardrails.yml` checks the PR title and every commit subject: lowercase `type(scope): description`, the description starting with `a-z` and using only `a-z`, `0-9`, spaces and `. ( ) / _ -`. Example: `fix(github): skip pull requests in issue lists`.
- Never push to `main`. Branch from the latest `origin/main` and open a draft PR only when asked. Body: `## Problem`, `## Change`, `## Verification`.
- Push a `v*` tag or run `release.yml` only when asked. Bump `version` in `package.json` and the `src/plugin.ts` descriptor together.
- No `Co-Authored-By` lines or AI attribution. Do not request reviewers or assign anyone.
