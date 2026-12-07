---
domain: server
owner: Tom
status: confirmed
---

## Scope

The server process and its edges: startup, the data-directory lock, binding, and host and origin checks in \`server/index.ts\`; hosted updates and restarts (\`server/updates.ts\`); the CLI's connection to the server (\`scripts/topiary.mjs\`); and the database schema and its migrations. What individual routes do belongs to the domain that owns the action.

## Invariants

What this domain refuses. Each id is written in full as `server/I1` elsewhere. Ids are permanent; a retired invariant keeps its id out of use.

| Id | Rule | Sources |
|---|---|---|
| I1 | The server listens on loopback unless `TOPIARY_HOST` says otherwise. Exposure beyond this machine is opted into, never the default. | [index.ts:64](https://github.com/aglowinthefield/topiary/blob/main/server/index.ts#L64) |
| I2 | A request whose Host is not loopback or an allowed host gets 403, so a web page can't reach the API through DNS rebinding; a state-changing request (anything but GET) that sends an Origin that isn't allowed gets 403 too. Extra hosts are opted into with \`TOPIARY_ALLOWED_HOSTS\`. | [index.ts:201](https://github.com/aglowinthefield/topiary/blob/main/server/index.ts#L201), [index.ts:300](https://github.com/aglowinthefield/topiary/blob/main/server/index.ts#L300), [index.ts:302](https://github.com/aglowinthefield/topiary/blob/main/server/index.ts#L302) |
| I3 | The CLI refuses a configured server URL that isn't on loopback unless \`TOPIARY_ALLOW_REMOTE=1\`. | [topiary.mjs:46](https://github.com/aglowinthefield/topiary/blob/main/scripts/topiary.mjs#L46) |
| I4 | One server owns a data directory at a time: it takes an exclusive lock before opening the database or recovering runs, and takes over a lock only when the server that held it is dead. | [index.ts:49](https://github.com/aglowinthefield/topiary/blob/main/server/index.ts#L49) |

## Proposed invariants

- Binding beyond loopback requires a token (card 9fa8c13b).
- The CLI never follows a redirect from its server to another host. Today it checks only the configured URL, and fetch follows redirects.
- Secrets never reach logs, transcripts or pull request bodies (card b1082f8b).
- Each schema migration runs once, and a failed one stops startup (card ae5e6723, PR #116). A start copies the database to `backups/` and then runs every pending migration in one transaction, so a failure leaves the database as it was and the startup error names the copy (card acfb78cf).
- Restoring a backup takes the data-directory lock, so it never replaces the database under a running server (card acfb78cf, extends I4).
- Startup refuses a database whose `user_version` is above what the code knows, naming both versions, before any migration runs (card 61de31fe).
- An install on the release channel moves `main` only to the commit that origin's tag for the latest published GitHub release points at, never to a commit on `origin/main` past it, and never by a local tag or a tag without a published release (card ad334eaf, `tests/update-channel.test.ts`).
- Every API route is declared once in `server/contract.ts`, with its request and response schemas: the route table refuses a route missing from either side, `docs/openapi.json` is generated from it and the build fails when that file is stale, and `tests/contract.test.ts` checks every route's answers against it, including the Content-Type and bytes of answers that are not JSON (card cf67c9dd). `tests/openapi.test.ts` feeds the same valid and invalid request bodies and query values to the document and to the server's own checks, the body schema plus the static checks Board makes on what the handler passes it, and every route with a body needs examples there (card 3f71c3d9).

## Standing questions

- Does this widen who can reach the API, or what a request from another origin can do? (I1, I2)
- Does this write anything secret where a log, transcript or pull request can show it?
- Can an old database still start, and does a new one refuse to start on older code?

## Cost model

Nothing here costs money directly; a hole here lets someone else start paid runs.

## Key files

- `server/index.ts`: binding, host and origin checks, routes.
- `server/contract.ts`: every route's schemas, from which `docs/openapi.json` is generated. The response shapes are in `shared/api.ts`; `src/model.ts` derives the UI's types from them.
- `server/updates.ts`: hosted updates and restarts.
- `scripts/topiary.mjs`: the CLI and its server URL check.
- `server/board.ts`: the schema.

## How to run things here

- `npm ci`, then `npm test` (Node 24) and `npm run build`.
- Focused: `node --import tsx --import ./tests/setup.ts --test tests/api.test.ts`.
