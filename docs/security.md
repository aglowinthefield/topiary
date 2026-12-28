# Trust model

This page covers what a Topiary run can read and write, which commands Topiary runs, what leaves your machine, what Topiary stores, and what it pushes.

## Can an agent push to my remote?

**Yes, if the Topiary server's account can.** Pi runs as that account, usually you, with the server's environment: its SSH agent, Git credential helper, `gh` login, and any tokens in the environment except `TOPIARY_DISCORD_WEBHOOK_URL` and `ALICE_DISCORD_WEBHOOK_URL`. Topiary doesn't sandbox it.

The prompt tells a card run not to commit, push, open a PR, merge, deploy, or post externally, and that instruction is the only thing stopping it. The one exception is before/after images for the pull request, when the repository's own agent instructions allow publishing them without asking.

Topiary itself pushes in the cases listed under [What Topiary pushes](#what-topiary-pushes), and never force-pushes.

The only branches it asks Git to push are `topiary/<card>` and, if you turn it on, `main`. Your Git config can add refs to those pushes: `push.followTags`, for example, sends annotated tags along.

To make a push by an agent impossible rather than unlikely, take away the credentials. See [Limiting what an agent can do](#limiting-what-an-agent-can-do).

## What a run can read and write

Every Pi process Topiary starts runs with the server account's permissions. Its working directory is where it starts, not a boundary: Pi's tools can read and write any path your user can, run any command, and reach the network.

| Pi process | Starts in | Tools | Saved session |
| --- | --- | --- | --- |
| Card run, retry, CI fix, hook fix, conflict fix | The card's worktree, `<data dir>/worktrees/<card>` | All of yours: tools, extensions, MCP servers, skills, context files | Yes, in Pi's own session directory |
| Agent reviewer | The card's worktree | All of yours | No |
| Card discussion | The card's worktree, or the server's directory before the first run | All of yours | No |
| Board chat | The repository's main checkout | All of yours | Yes, in `<data dir>/chat-sessions/` |
| PR title and body draft, chat topic | The card's worktree, or the main checkout | No model tools, MCP servers, skills, or context files. Your Pi extensions still load and run as the server account. | No |

- A card worktree shares the repository's `.git` directory, so a run can create, move, or delete any branch or ref in your repository, including `main`.
- Board chat works in your main checkout. It is told to edit files there only when you ask.
- The prompt for a CI fix run authorizes `gh pr edit`, `gh pr comment`, and `gh run rerun --failed` on that card's own pull request. It is still told not to push.
- Every process can reach Topiary's API, which has no authentication. Card runs get `TOPIARY_URL` so `topiary attach` can save evidence, and board chat drives the board through the CLI. An agent could start, approve, or archive cards the same way you can.
- `IMPRESSION_SESSION` is `read` for card runs and `off` for reviewers, drafts, and chat topics, so Impression never uploads their transcripts. Chats and discussions run with your own setting.

## Commands Topiary runs

Besides Pi, the server runs these as your user:

- **`git`** in the repository and card worktrees: worktree add and remove, status, diff, commit, merge in a temporary worktree under `<data dir>/integrations/`, fast-forward `main`, `git fetch origin --prune`, and the pushes below. Commits use your `user.name`, `user.email`, and signing config.
- **`TOPIARY_LOOPS_COMMAND`**, if you set it: your own command, to list [loops](server.md#loops) on Today and to show, edit, pause and run one. Anyone who can reach the API can then change the instructions an agent follows unattended, as your user, and a save can push to the repository those instructions come from. The page shows the instructions exactly as they are on disk, so keep credentials out of them.
- **Repository hooks**: `pre-commit` and `commit-msg` when Topiary commits, and `pre-push` when it pushes. Hooks are code from the repository, which the agent may have edited.
- **A `pre-push` dry run at Review**, on pull-request boards without unattended review or automatic pull requests (those push at Review anyway). A later push of that exact commit skips the hook with `--no-verify`.
- **`wt`** ([Worktrunk](https://worktrunk.dev)), when installed: `wt hook pre-start` and `post-start` in each new worktree, `wt step rebase`, and `wt remove`. Those hooks run commands from the repository's `.config/wt.toml`. Set `TOPIARY_WT_BIN=` (empty) to skip them.
- **`gh`**, for boards with a GitHub remote: reads (`gh api` for branch rules and protection, `gh pr list`, `gh pr view`, `gh run view --log-failed`, card PRs with their checks and comments over GraphQL) and writes (`gh pr create`, `gh pr comment`, `gh pr ready` (and `--undo`, which turns a PR back into a draft), and a reaction on `/topiary` comments it acts on).
- **`pi --list-models`**, to fill the model pickers.
- **`systemd-run --user --scope`**, when Topiary runs as a systemd user service: once at the first run to check it works, then for each card run, so the run's Pi gets its own transient scope (`topiary-run-<run id>.scope`, in the service's slice) and a service restart doesn't end it.
- **`scripts/update.sh`**, under `topiary service`: every 2 minutes, a request to `api.github.com` for the latest published release of Topiary's `origin` and a `git fetch` of that release's tag, or with `TOPIARY_UPDATE_CHANNEL=main` a `git fetch` of `origin/main`. Installing (a fast-forward to that commit, `npm install`, and a UI build) runs on its own when every pending change is UI-only or nothing a restart waits for is running (card runs don't count), and otherwise waits for **Update and restart** when the update needs a restart.

Topiary no longer runs a separate verification command. The agent reviewer runs the checks the repository's `AGENTS.md` and `CLAUDE.md` ask for, with all of its tools.

## What leaves the machine

```mermaid
flowchart LR
  subgraph machine[Your machine]
    server[Topiary server]
    pi[Pi processes]
  end
  pi -->|prompts, files and command output the agent reads| provider[Model provider]
  pi -->|whatever your extensions and MCP servers do| other[Their services]
  server -->|fetch, push topiary/CARD, gh API| github[GitHub or your origin]
  server -.->|opt-in: card title, repository, run summary or error| webhook[Your webhook URL]
  server -.->|opt-in: card title and repository, encrypted| webpush[Browser push service]
  server -.->|opt-in: anonymous counts| otlp[Your OTLP endpoint]
```

- **Model provider traffic.** Pi sends the prompt (card title and description, your review comments, PR comments, CI log excerpts, the diff for reviews and PR drafts) and every file or command output the agent reads to the provider your Pi uses. Topiary adds no provider of its own.
- **Your Git remote.** Topiary runs `git fetch origin` on any board whose repository has an `origin`, including local-merge boards. It pushes only in the cases below.
- **GitHub, in pull request mode.** Pushed branches, PR titles and bodies (with the run summary), and Topiary's PR comments are visible to anyone who can see the repository. Topiary never publishes card attachments. A card's agent publishes its before/after images itself, before you approve, when the repository's agent instructions on `main` allow that without asking and say where, such as a private evidence repository. Who can see them depends on that place.
- **GitHub branch rules.** A board with a GitHub remote link calls `gh api` to check branch protection, whichever mode it uses.
- **Your webhook**, when you set one in Settings (or, until the next release, `TOPIARY_DISCORD_WEBHOOK_URL` or `ALICE_DISCORD_WEBHOOK_URL`): the card title, the run summary or the error for a failed run, the attempt number and the run's model cost. The JSON format also sends the card and run ids and the repository path. It goes to whatever `http` or `https` URL is set, and anyone who can reach the server can change that URL.
- **Web Push**, when you turn on notifications in a browser: the card title, repository name, and a short status, encrypted for that browser and delivered through the browser vendor's push service.
- **Telemetry**, only with both `TOPIARY_TELEMETRY_ENDPOINT` set and the Settings toggle on. [docs/telemetry.md](telemetry.md) lists every field.
- **Topiary's own updates**, under `topiary service`: a fetch from Topiary's repository every 2 minutes, and npm packages whenever an update installs, which UI-only updates, and any update while nothing is running, do without asking.

The server listens on `127.0.0.1` with no login. If you bind it elsewhere, anyone who can reach the port controls every board. See [Hosting on another machine](server.md#hosting-on-another-machine).

## What Topiary stores

Everything sits in `~/.local/share/topiary/` (`TOPIARY_DATA_DIR` changes it):

- `topiary.sqlite`: boards, cards, attempts, run reports, assistant text from transcripts, costs, review and discussion comments, chat messages, settings, and Web Push subscriptions. The webhook URL is stored here in plain text.
- Board chat messages store an excerpt of each tool call the chat agent made: up to 500 characters of its input and 4,000 of its output. The full chat session is separate, under `chat-sessions/`.
- `runs/<run id>/`, while a card run is active, readable only by your account: the run's log (`events.jsonl`), which keeps only what Topiary reads from Pi's events (text, tool names and arguments, turn ends, usage, the report) and no tool results or prompts, with known secrets replaced before it is written, keys and text split across events included; the redacted tail of Pi's stderr and of the shim's own errors; Pi's exit; and the run's limits (`run.json`), which hold no prompt or command line. Pi's command and the secrets to hide reach the shim on stdin, never on disk. Before Settings saves a new webhook, every active shim must acknowledge its redaction rules. On Unix the credential socket is in an owner-only directory under `/tmp`. The shim signs a fresh challenge with a run-specific key supplied on stdin; the server checks it against the public key pinned in its database before sending credentials. On Windows, wait for runs to finish before changing the webhook. A restarted server reads these to pick the run up again; its checkpoint in the database holds hashes of the worktree listing and of the tool calls stuck detection compares, never the names. Topiary deletes the directory when the run finishes; it keeps only the transcript text above, and failure and stuck records can quote part of a tool call, such as the command or path a run was stuck on.
- `worktrees/<card>/`: each card's checkout. Pull request boards remove it once the PR merges; local-merge boards keep it.
- `attachments/<card>/`: files attached to cards and discussions, kept until you purge them.
- `chat-sessions/`: Pi sessions and images for board chats.
- `logs/topiary.log`: the server's console output, rotated at 10 MB with 3 old files kept. It includes Pi's stderr from failed runs, which can hold request details.
- Topiary writes `[redacted]` in place of the webhook URL and of environment values of 12 or more characters whose names contain `TOKEN`, `SECRET`, `KEY`, `PASSWORD` or `WEBHOOK`, in its log, stored transcripts, chats, and pull requests. Other secrets an agent reads, such as files or `gh` output, are stored as Pi wrote them.
- `push-vapid.json` (mode `0600`), the Web Push key, plus `server.lock`, `wrap-up/`, and `integrations/` scratch space.

Outside that directory:

- Pi keeps card-run sessions, with their tool calls and results, in its own session directory, set by your Pi config. Nursery reads matching session files under `~/.pi/agent/sessions` only. A time-lapse can show messages, thinking notes, commands and tool output. Topiary redacts its known secrets and hides text that looks like pasted credentials, but cannot recognise every secret in a session.
- Your repository gets `topiary/<card>` branches, card merge commits on `main`, and a `topiary-recovery/<sha>` branch before Topiary resets `main` to `origin/main` at your request.
- `topiary service` keeps settings in `~/.config/topiary/topiary.env`.

## What Topiary pushes

| When | What Topiary pushes | Who decided |
| --- | --- | --- |
| Local board, Approve | Nothing, unless **Push main to origin after merging** is on. Then `git push origin main`. | You |
| Unattended review approves an automatic conflict repair (local board) | The repaired card merges into local `main`; nothing is pushed unless **Push main to origin after merging** is on. Only when the repair changed nothing but the files that conflicted; see [Conflict repair on local boards](automation.md#conflict-repair-on-local-boards). | The agent reviewer. Otherwise the agent reviewer never merges on a local board. |
| Pull request board, Approve | `topiary/<card>`, then `gh pr create` or an update to the open PR | You |
| Unattended review approves (pull request board) | `topiary/<card>` and the PR | The agent reviewer |
| **Merge automatically** is on (pull request board, the default) | `gh pr merge --squash --match-head-commit <head>` on the card's PR, never `--admin`. Only when the agent reviewer approved the exact tree at the head on the latest attempt, every check it left for a person is ticked, the head is the commit Topiary pushed and holds all the card's local work, and GitHub reports the PR targets main with no conflict, no merge queue and passing checks, while main's tip isn't failing. On a board whose PRs merge through a comment-driven queue (from `.mergify.yml` or Trunk's merge-queue config on main, or your choice), the same conditions post `@mergifyio queue` or `/trunk merge` instead, and the queue merges. GitHub's own merge queue stops both. | The agent reviewer, plus you for any checks it left for a person |
| You press **Merge** or **Queue merge** on the Pull requests page | `gh pr merge --squash --match-head-commit <head shown>`, or the board's queue command as a PR comment; refused if the PR URL, method, or head no longer matches the row you pressed | You |
| Topiary pushes to a branch with an open PR it queued (Approve, an automatic push, publishing a local merge) | `@mergifyio dequeue` and/or `/trunk cancel` on each such PR first, one per queue it put the PR in; nothing is pushed if one fails | Whoever decided the push |
| **Open pull requests automatically** is on | `topiary/<card>` and its first PR, as soon as a run reaches Review | Nobody reviewed it |
| Both of the above are on | The reviewer goes first. Its approval opens the PR. When it hands the card to a person or runs out of reruns, Topiary still pushes and opens a PR ready for review with its findings first in the description. The card stays **Needs you**; automatic CI and conflict fixes pause for that attempt. | The agent reviewer, then nobody |
| CI fix run reaches Review | The fix, to the same PR | Topiary, up to 3 CI fixes per card |
| Conflict repair run reaches Review (the PR conflicts with `main`) | The merge with `main`, to the same PR | Topiary, until 3 repairs fail or 10 have been tried on the card |
| **Publish as PR** | The approved commit to `topiary/<card>` | You |
| `/topiary` comment on the card's PR | Nothing on its own. The new attempt goes through review like any run. | You, or the agent reviewer if unattended review is on |

Unattended review starts on for every board you add, so on a pull-request board an agent's approval pushes unless you turn it off, and on a local board an agent-approved conflict repair merges into `main`. Turning it off doesn't stop CI fixes and conflict repairs from pushing to an open PR.

CI fixes and conflict repairs share one automatic push. It waits for you when the run has draft review comments or requested changes, or when an approval is already in progress.

Pushes use your Git credentials and run the repository's `pre-push` hook, apart from the exact commit that passed it at Review.

Every push is a plain push, so a remote branch holding commits Topiary lacks refuses it. Topiary never pushes to a PR you linked by hand.

## Sentinels

Sentinels are gone, and they push nothing. Before their removal, a sentinel made job cards for broken PRs and for `/topiary` comments on any PR in the repository, and Topiary pushed each job's result straight to that PR's branch without Approve, including PRs Topiary didn't open. Upgrading archives their old job cards once.

## Limiting what an agent can do

Topiary has no setting that removes an agent's access. These steps do:

- **Remove push credentials** from the user or container that runs Topiary: no SSH key with write access, no credential helper, no `gh` login. Local-merge boards work without them. Pull request boards need them for Topiary's own pushes, so an agent gets the same access.
- **Protect `main` on the remote** with a ruleset that requires pull requests. A stray push then can't land on `main`, though it can still create branches.
- **Use a fine-grained token** for `gh` scoped to the repositories you add, if Topiary must push.
- **Run Topiary on a separate machine or account** that holds only the repositories and secrets you want agents to see. See [Hosting on another machine](server.md#hosting-on-another-machine).
- **Only add repositories you trust**, since their hooks, `.config/wt.toml`, and `AGENTS.md` run or steer agents with your permissions.
