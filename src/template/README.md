# example-backend-convex

A Convex backend built with [`jive-abstract-backend-convex`](https://github.com/jive-sh/jive-abstract-backend-convex).

## Structure

- [`convex/schema.ts`](convex/schema.ts): Convex database schema (`deploys` table).
- [`convex/deploys.ts`](convex/deploys.ts): `deploys:record` (`afterDeploy` internal mutation) and `deploys:latest` (indexed public query).
- [`convex/http.ts`](convex/http.ts): HTTP router exposing `GET /health`.
- [`test/deploys.test.ts`](test/deploys.test.ts): In-memory `convex-test` unit tests for the deploy functions.
- [`convex.json`](convex.json): Enables static API and static data model codegen for standalone client packages.

## Configuration

Update `jive["backend-convex"]` in [`package.json`](package.json) before your first deploy:

- Set `team` to the numeric ID of your Convex team.
- Set `project` to your Convex project slug and `clientPackageName` to the npm name of the generated client package.
- Provide `CONVEX_TEAM_ACCESS_TOKEN` (and `NPM_TOKEN` for publishing the client) in repository secrets.

## Development

```bash
bun install
bun run dev
bun test
```

## Jive CI/CD

All six Jive CI/CD hooks (`build-plan`, `build`, `audit`, `deploy-plan`, `upload-artifacts`, `deploy`) run through `jive-backend-convex`:

- `bun run jive:cicd:build` validates `package.json` and `convex.json`, type-checks `convex/`, and writes `package.schema.json`.
- `bun run jive:cicd:audit` runs type-checking, tests, linting, formatting, Renovate validation, and Convex query scan checks.
- `bun run jive:cicd:deploy` pushes Convex functions to each environment's deployment and publishes the typed client package.
