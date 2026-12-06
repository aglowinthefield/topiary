# Topiary

<img src="docs/images/topiary.png" alt="Topiary" width="96" align="right" />

A local kanban board that hands coding tasks to [Pi](https://pi.dev) agents, one Git worktree per card. On GitHub boards, Topiary can merge an agent-approved PR after checks pass. On local boards, only an agent-approved conflict repair merges without your approval. It runs on `127.0.0.1` with one SQLite file and no account. Pi runs with your credentials, so read the [trust model](docs/security.md) first.

## Install

You need Node 24.10, Git, and [Pi](https://docs.pi.dev/latest/quickstart) 1.0.4 or newer as `pi` on your `PATH`, with a [model provider set up](https://docs.pi.dev/latest/providers).

```sh
git clone https://github.com/aglowinthefield/topiary.git && cd topiary
node scripts/latest-release.mjs checkout && npm install && npm link
```

This installs the latest published release, and a service keeps installing new releases. `latest-release.mjs checkout` moves `main` to that release, and `npm link` puts the `topiary` command on your `PATH`. If there is no release to move to, it stops there and installs nothing.

To run every commit on `main` instead, run `npm install && npm link` in the clone without the `latest-release` step. For a service, also set `TOPIARY_UPDATE_CHANNEL=main` in `~/.config/topiary/topiary.env` (see [update channels](docs/upgrading.md#a-service-updates-itself)).

Then start one server. Both of these use port 4317 and the same data directory:

- `npm run dev` serves the board on http://127.0.0.1:5173 and reloads when the code changes.
- `topiary service install` runs it in the background on http://127.0.0.1:4317 and updates it.
- On Windows, neither works yet: follow [Windows](docs/server.md#windows).

## Your first ten minutes

Try Topiary on a throwaway repository first, so your first card can't change real code. Pi still runs as you and can reach your other files, so the [trust model](docs/security.md) applies here too.

1. Make the repository. Its README has two typos for Pi to fix:

   ```sh
   mkdir ~/topiary-sandbox && cd ~/topiary-sandbox
   git init -b main
   echo "This repositry is a sandbox for trying Topiary. It holds nothing you would mind loosing." > README.md
   git add README.md && git commit -m "Add a README with two typos"
   ```

2. Open the board and enter `~/topiary-sandbox` as the repository. The setup screen first runs the `topiary doctor` checks and shows a fix for each failure.
3. Create setup's first card, **Fix typos in the README**, then click **Move to Ready** and **Start**. The run costs about $0.10 to $0.50 in model tokens.
4. When Pi finishes, the card moves to **Review**. A second Pi agent reviews it, using more tokens, and then the card waits for you.
5. Read the diff, which should change only `README.md`, and click **Approve and merge into local main**. To see a retry instead, comment on a line and click **Request changes**.
6. Check that it landed: `git -C ~/topiary-sandbox log --oneline` shows the card's commit and its merge on `main`, and `README.md` now says "repository" and "losing".

If you already have a board, the setup screen doesn't appear. Run `topiary board-add` and then `topiary add fix the typos in README.md` in `~/topiary-sandbox`, and start the card from **Ready**.

To clean up, open the repository's edit (pencil) dialog, click **Remove repository from Topiary**, and delete `~/topiary-sandbox`. Then add a real repository with **Add repository**, or `topiary board-add` inside it, and capture work with `topiary add fix the flaky login test`.

Docs: [Reference](docs/reference.md) · [CLI](docs/cli.md) · [Troubleshooting](docs/troubleshooting.md) · [Upgrading](docs/upgrading.md) · [Trust model](docs/security.md) · [Contributing](CONTRIBUTING.md) · [Hermes comparison](docs/hermes.md)

## Why Topiary

![Clipped box hedges in rows and blocks on a hillside](docs/images/hedges.jpg)

- **A workspace per card.** Every card starts in its own worktree and branch (`topiary/CARD_ID`), so parallel runs don't share files. That's a starting point, not a boundary: Pi runs with the server account's files and credentials and can edit your main checkout too. The [trust model](docs/security.md) says what a run can reach.
- **You approve.** A finished run only reaches **Review**. New boards start with unattended review on: an agent reviewer checks each finished card, and on a GitHub pull-request board its approval pushes the branch and opens a PR. Turn it off per board in its settings. Topiary also pushes CI fixes and conflict repairs to an open PR by itself; the [push table](docs/security.md#what-topiary-pushes) lists every case.
- **Parallel.** Several cards can run at once, and cards can wait on other cards.

![You reach the Topiary server from the board or the topiary CLI. The server keeps cards in SQLite, gives each card its own Git worktree, and spawns a pi agent that edits it. Only your approval merges a worktree into local main.](docs/images/architecture.svg)

## Problems it solves

- **Agents step on your work.** Running an agent in your checkout mixes its edits with yours. Topiary gives each task a separate worktree.
- **Parallel tasks collide.** Cards run side by side without sharing files, and dependencies make a card wait until the cards it needs are Done.
- **Changes land unreviewed.** Review shows the diff and lets you request changes. Turn off **Merge automatically** in a GitHub board's settings to keep the final decision.
- **Work gets lost between sessions.** Cards, attempts, transcripts, costs and review history stay on the board, and a retry continues the same Pi session.
- **Spend is invisible.** Each attempt shows its tokens and cost, the board shows the last 24 hours, and an optional daily budget stops automatic pickup.
- **Babysitting.** Opt-in automatic pickup starts Ready cards for you, and unattended review (on for new boards) checks finished cards, sends fixable problems back, and opens the PR on pull-request boards without you.

## Platforms

| Part | Runs on | Status |
| --- | --- | --- |
| Server, web board and CLI | macOS, Linux, Windows | Supported. Windows has no `topiary service` command yet; see [Windows](docs/server.md#windows). |
| [Desktop client](docs/desktop.md) | macOS, Linux, Windows | Preview. Build it yourself; v1 has no signed installers, notarization or automatic updates. |
| [iOS client](ios/README.md) | iOS | Preview. Build it from Xcode. Release signing and App Store distribution are out of scope for v1. |

Both clients connect to a Topiary server you already run. The Tauri desktop client has no Electron or bundled backend: run `npm run desktop:dev` after installing the Tauri platform prerequisites, and see the desktop guide for server access, builds, tests and platform limits.

## What's next

- Read-only Linear import into local cards, keyed by issue ID. Topiary won't write to Linear.
- Better process identity checks for interrupted runs on macOS and Windows, beyond PID liveness. Linux already checks the process's working directory.
- External CI before approval and automatic card creation.

## License

Topiary is under the [Functional Source License, Version 1.1, ALv2 Future License](LICENSE) (FSL-1.1-ALv2). You can use, change and share it for any purpose except offering a product or service that competes with Topiary. Two years after each release, that release's code also becomes available under the Apache License 2.0.
