# Contributing to Topiary

Issues and pull requests are welcome.

## Reporting a bug

Check [Troubleshooting](docs/troubleshooting.md) first: it explains every `topiary doctor` warning and failure. If that doesn't help, open an issue with the [bug report form](.github/ISSUE_TEMPLATE/bug.yml). It asks for your version, OS, `topiary doctor` output and logs. Issues are public, and doctor output and logs include paths, your Git name and email, and hostnames, so review them and remove anything you don't want public before you paste.

## Setting up

You need Node 24.10 and Git. The tests use a fake offline `pi`, so you don't need Pi or a model provider to run them.

```sh
npm install
npx playwright install chromium   # the UI tests drive Chromium
npx playwright install webkit     # macOS only: the UI tests use WebKit there too
npm run dev                        # the board on http://127.0.0.1:5173
```

`npm run dev` doesn't start on Windows. To try a change there, follow [Windows](docs/server.md#windows). `npm test` and `npm run build` run there as they do in CI.

## Checking a change

```sh
npm test               # fake offline pi and temporary Git repositories; no model calls
npm run build          # format:check, lint, knip (dead code), tsrs, the OpenAPI check, and vite build
npm run format         # fixes formatting in the covered frontend files
```

CI runs the full matrix on `main`. On pull requests, most docs-only changes skip tests. Changing, moving, or deleting `docs/troubleshooting.md` runs the tests because doctor links to its headings. Changing `docs/openapi.json` also runs checks because the build verifies the generated schema.

- Tests never touch repositories you've added to Topiary.
- The formatter check covers the board, card details, review, attempts, usage, API, and model modules. It doesn't cover server or test files yet.
- For UI changes, `DESIGN.md` is the source of truth. Keep it in step with `src/style.css` and run `npm run design:lint` after changing either.
- For desktop client changes, run `npm run desktop:test`. The [desktop guide](docs/desktop.md) covers its prerequisites.

## Pull requests

- Keep a change focused on one thing, and add or update a test for behavior you change.
- A schema change is a new file in `server/migrations`, named by the current UTC time (`20261128T1530-add-priority.ts`), whose default export is a plain synchronous function that changes the database. It imports only `node:` modules and copies any app value it needs, such as a default, so a later app change can't change what it writes. Each runs once, in filename order, after `00000000T0000-baseline.ts`. A start runs every pending one in a single transaction, after copying the database to `<data dir>/backups/`, so a failure leaves the database as it was and the server refuses to start, naming the copy. Never edit one that has shipped.
- Put a new feature's tests in a new file named for the feature (for example `tests/today-capture.test.ts`), so parallel changes don't conflict in one shared file.
- For a change users notice, add a file to [changelog.d](changelog.d) named for the change (`changelog.d/review-any-size-diff.md`) holding its bullet. Don't edit `CHANGELOG.md`: a file per change keeps open pull requests from conflicting there, and `npm run release` moves the files into the release's section.
- Use the [reference index](docs/reference.md#contents) to find the guide for your change. If a section moved while your PR was open, apply your edits to that section in its new guide. Keep the rest of the guide as it is on `main`.
- `docs/personas/` holds the rules each domain (runs, delivery, server) must not break. Cite them by id, such as `runs/I1`. A change that relies on a new rule proposes it under Proposed invariants in its domain's persona.

By contributing, you agree that your work is licensed under the [Functional Source License, Version 1.1, ALv2 Future License](LICENSE) (FSL-1.1-ALv2).

## Releasing

Pushing a `v*` tag runs `.github/workflows/release.yml`, which creates a GitHub release. Its notes are the first `CHANGELOG.md` section headed with that version, as `node scripts/release.mjs --notes 0.2.0` prints it.

v0.2.0 lands through a pull request that sets the version and adds the written `## 0.2.0` section. Only the operator publishes it. To publish once that pull request has merged:

1. Find the commit that landed it on `main`: `gh pr view <number> --json mergeCommit --jq .mergeCommit.oid`.
2. Run `git fetch origin`, then tag that commit: `git tag -a v0.2.0 -m "topiary v0.2.0" <commit>`.
3. Run `git grep -c -E '^## 0\.2\.0( |$)' v0.2.0 -- CHANGELOG.md` and confirm it reports exactly one heading. Run `git diff --exit-code v0.2.0 -- CHANGELOG.md scripts/release.mjs` to verify both local files match the tag. Read the full output of `node scripts/release.mjs --notes 0.2.0`, the notes the workflow will publish. If they are correct, push only the tag: `git push origin v0.2.0`.

Don't run `npm run release -- 0.2.0` for this release. It inserts a second `## 0.2.0` section, built from merge commit subjects, above the written one, and the workflow publishes the first match.

To build the npm package `@aglowinthefield/alice` for a tagged version, check out the tag and run `npm run package`. It builds the UI and bundles the server and CLI into `build/package`, then packs `build/aglowinthefield-alice-<version>.tgz`. It never publishes. Try the tarball with `npx --yes --package ./build/aglowinthefield-alice-<version>.tgz topiary`, then publish it yourself with `npm publish ./build/aglowinthefield-alice-<version>.tgz --access public`.

For a later release, `npm run release -- <version>` on a clean checkout of `main` sets the version in `package.json`, `package-lock.json`, `docs/openapi.json`, `src-tauri/tauri.conf.json`, `src-tauri/Cargo.toml` and `src-tauri/Cargo.lock`. It adds a `CHANGELOG.md` section from the files in `changelog.d`, in file name order, removes them, commits, and creates the tag. It doesn't push.
