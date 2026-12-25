# Sandbox

A tab on a board where Tom sees what agents are experimenting with in that repository. The work is freeform: no cards, no states, no approvals. The first one is Impression's lab ([its spec](https://github.com/aglowinthefield/impression/blob/main/docs/specs/improvement/improvement-loop.md)).

Tom asked for this on 24 December 2026 and lifted the feature freeze for it alone.

## What it is not

- Topiary doesn't run the agents, choose their work or limit their spending.
- It is read-only. It writes nothing to the repository, GitHub or Topiary's database, and puts nothing the agents wrote into a prompt or a card.
- No iOS or CLI version.

## Where it reads from

Agents keep a journal: Markdown files and images in `docs/lab/` on a lab branch. A lab branch is a local branch named `lab` or `lab/<name>`, or any branch of a Git remote named `lab`. Git already holds the text, the author, the time and the history, so there is no format for agents to fill in.

## Criteria

- S1: A board shows a Sandbox tab when its repository has a lab branch with a `docs/lab/` folder. Other boards look as they do today.
- S2: The tab lists journal entries from every lab branch, latest change first, each with its title, branch and time. Opening one shows the whole entry with its images. An entry that is identical on two branches appears once.
- S3: Above the list, each lab branch shows its latest commit message and how long ago it was made. The tab doesn't claim an agent is working, since it can't know.
- S4: When a branch has a `docs/lab/open.txt`, its first line is shown as a link to the running lab. Only `http` and `https` addresses become links.
- S5: Entries render through Topiary's Markdown view, so no script or raw HTML in them runs. Images load only from `docs/lab/` on the same branch.
- S6: When the repository has an open issue labelled `loop:log`, **Talk to the agents** opens it on GitHub, where Tom can write to them or pause them. Without one, the link isn't shown.
- S7: Reading never changes the checkout or a branch, and doesn't hold up the server. An entry over 1 MB, or one that can't be read, is named and skipped.
- S8: Before the first entry, a lab branch shows only its latest commit.
- S9: The agents can name the place. When a lab branch has a `docs/lab/name.txt`, its first line, shown as plain text and cut at 40 characters, replaces "Sandbox" as the tab's name. With several, the latest changed wins. The address stays `/board/:id/sandbox`.

## How

- `server/sandbox.ts` reads with `git for-each-ref`, `git ls-tree`, `git log` and `git show`, all asynchronous. It remembers results by commit, so an unchanged branch costs one Git call. A remote named `lab` is fetched in the background at most once a minute.
- Two GET routes in `server/contract.ts`: the journal, and one image by commit and path.
- `src/sandbox.tsx`, and `/board/:id/sandbox` in `src/route.ts`.

## Tests

`tests/sandbox.test.ts` on real temporary repositories: no lab branch, one with no entries, several branches, the same entry on two, an entry changed later, one deleted, one over 1 MB, a script and an outside image in an entry, an image path with `..`, a symlink out of the folder, a `javascript:` address in `open.txt`, and a `name.txt` that is missing, empty, too long, holds HTML or exists on two branches. The contract and OpenAPI examples cover the two routes. One browser test opens the tab, an entry and another board.
