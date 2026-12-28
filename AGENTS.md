# Topiary agent notes

## Scope

Topiary takes a coding card that's already **Ready** and gets it merged correctly without Tom.

Topiary owns the worktree, run, review, push, pull request, and merge. It fixes CI failures and merge conflicts and shows each card's state and cost.

Topiary does not own:

- **Intake and planning.** No triage, prioritisation, issue sync, or task decomposition.
- **How the agent thinks.** Pi owns models, tools, skills, memory, roles, and profiles.
- **Anything after merge.**
- **Other trackers.** Never write to GitHub Issues or Linear.
- **Non-coding work.**

Anything that plans or routes work runs outside Topiary. It sends work in with `topiary create --key KEY` and reads the result with `topiary show --key KEY --json`.

### Feature freeze

Only Tom can lift the freeze, and only after 50 work issues have merged through Topiary. Until then, these rules take precedence over the notes below:

- Do not add features, modules, plugin systems, clients, or card states.
- Exception: the Sandbox tab in [docs/specs/sandbox.md](docs/specs/sandbox.md), which Tom asked for on 2026-12-24. Nothing beyond that spec is covered.
- Exception: Nursery and Time-lapse and their upkeep. Tom asked for “more UI about agent introspection and activity” on 2026-12-25.
- Exception: the Loops section on Today and a page per loop, which Tom asked for on 2026-12-28. The page shows what a loop is, edits its instructions and schedule, and pauses, resumes or runs it, all through `TOPIARY_LOOPS_COMMAND`. Topiary itself never runs a loop on its own, creates or deletes one, or edits the script that enforces its limits.
- Change Topiary only to fix a bug that blocked a real card on a real repository. The card or PR for the fix must name the blocked card.
- For each new idea or bug that blocked nothing, add one line to [docs/later.md](docs/later.md) and write no code.
- On every Topiary card, the agent reviewer must treat anything outside this scope as a **Non-goal**.

## Working in this repo

- Treat `DESIGN.md` as the source of truth for visual decisions, and load the `house-style` skill for UI work. Keep `DESIGN.md` in step with `src/style.css` and run `npm run design:lint` after changing either.
- Cards you file on the Topiary board after discussing a Topiary change with Tom go straight to Ready (`topiary create`, then `topiary ready <id> --yes`), not Triage.
- Put a new feature's tests in a new file named for the feature (for example `tests/today-capture.test.ts`), so parallel cards don't all append to the same shared file and conflict. Add to an existing file only when the test covers behaviour that file already tests.

## Invariants

- `docs/personas/` holds one persona per domain (runs, delivery, server): its scope and the rules it refuses to break, with sources. Cite them by id (`runs/I1`). A change that relies on a new rule proposes it under Proposed invariants in its domain's persona.

## Philosophy

Design decisions here follow [Tom's philosophy](https://github.com/aglowinthefield/skills/blob/main/philosophy/PHILOSOPHY.md), also at `~/code/PHILOSOPHY.md` where that checkout exists. Read it before adding a module, a seam with another project, a loop, a schema change or a test strategy. A `## Departures` section in this file lists where this repo breaks it on purpose.
