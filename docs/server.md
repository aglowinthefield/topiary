# Server and hosting

Where Topiary keeps its data, the environment variables it reads, how it restarts, and how to host it on another machine or run it as a service. For the rest of the reference, see [the reference index](reference.md#contents).

## Server, data, and restarts

- The server listens only on `127.0.0.1` and has no authentication. Don't expose it on a network.
- Data and worktrees live in `~/.local/share/topiary/`. To change this, set `TOPIARY_DATA_DIR`. You can also set `TOPIARY_PORT`, `TOPIARY_PI_BIN` to use a different `pi` binary, and `TOPIARY_WT_BIN` to use a different `wt` binary. Set `TOPIARY_WT_BIN=` (empty) to turn off Worktrunk hooks. A relative path in these settings, or in `TOPIARY_GH_BIN`, counts from the directory the server starts in. Paste a URL into **Webhook** in Settings and Topiary posts a message to it when a run finishes. The **JSON** format posts `{ event, title, detail, card: { id, title, repo }, run: { id, attempt, status, cost } }`, where `event` is `run.finished` for a card ready for review (`detail` is the run summary) or `run.failed` (`detail` is the error). The **Discord** format posts the same message as a Discord embed, for a Discord channel webhook. A run you stop with **Stop** finishes as failed and is posted; a run cut off by a server restart is interrupted and is not. The URL is a secret: Settings hides it. Any `http` or `https` URL without a username or password is accepted, so anyone who can reach the server can point it elsewhere. When Settings has no webhook, `TOPIARY_DISCORD_WEBHOOK_URL`, then `ALICE_DISCORD_WEBHOOK_URL`, still applies in Discord format, with a warning at startup; both go away in the next release. Agents don't inherit `TOPIARY_DISCORD_WEBHOOK_URL` or `ALICE_DISCORD_WEBHOOK_URL`, and wherever an agent, a command or a person repeats the webhook, its token, or an environment value of 12 or more characters whose name contains `TOKEN`, `SECRET`, `KEY`, `PASSWORD` or `WEBHOOK`, Topiary writes `[redacted]` instead: in its log, in the text it stores for display (only the Settings row keeps the webhook), in push progress, a chat's live transcript and PR drafts, and in pull request titles, bodies and comments. Streamed text holds back an end that could be the start of a secret until the next chunk arrives. **Notify this browser when a card needs you** in Settings turns on Web Push for that browser: a notification when a card becomes your turn in Review (nothing else, such as the agent reviewer or GitHub CI, still holds it) or fails, even with no Topiary tab open. Clicking one opens the card. At most once a day, and only when some Review card has sat there longer than its board's **Days in Review before a card is stale** (board settings, 3 by default, 0 for off), a digest lists those cards and opens Today, where each has Approve and Close; the board marks them **Stale**. Each browser turns it on separately, it needs HTTPS or localhost (see [HTTPS on a tailnet](#https-on-a-tailnet)), and cards that already needed you are not replayed. Brave needs **Use Google services for push messaging** turned on (Settings → Privacy and security); without it, and in Chromium builds without Google services, subscribing fails with "push service error". The server checks every 10 seconds and keeps its push key in `push-vapid.json` in the data directory. Set `TOPIARY_TELEMETRY_ENDPOINT` to an OTLP/HTTP endpoint to show an opt-in Settings toggle for anonymous usage counts; nothing is sent without both. [docs/telemetry.md](telemetry.md) lists every field. Set `TOPIARY_METRICS=1` to serve Prometheus metrics on `/metrics` for your own scraper; [docs/metrics.md](metrics.md) lists them.
- On Windows, Topiary finds `pi`, `wt` and `gh` through `PATH` and `PATHEXT`, and runs npm's `pi.cmd` shim as `node cli.js`. Repository paths can be `C:\\code\\app` or `~\\code\\app`. Data lives in `%USERPROFILE%\\.local\\share\\topiary`. A run's **Stop** and its run timeout end Pi and every process Pi started: Topiary starts Pi through Windows PowerShell (`powershell.exe` from System32, built into Windows), which puts it in a job object that nothing can leave, so a program that asks to break away from its job fails to start there.
- The new-card dialog uploads its files before the card exists, as raw bodies to `POST /api/boards/:board/uploads?name=` (the same form as attachment uploads), then lists the returned IDs in the create's `uploads`. The card is made with its files in its lane by that one request, so pickup can't start it before its files are there, and closing the dialog mid-upload leaves no card. An upload is claimed once, by a card on its own board; one nobody claims is removed after a day or at the next startup. The files move onto the card, and the card is read back, before its transaction commits, so a file that can't be moved or a failed read makes no card, and nothing moves the files off a card once it is saved.
- Files attached to cards and discussion messages live in `<data dir>/attachments/<card id>/`. Clicking an image thumbnail opens it in a lightbox: the arrow keys, the side buttons or the thumbnail strip step through the other images in the same list, **Full size** shows the image at its natural size (scroll to pan), and **Open original** opens the file in a new tab. Cmd- or Ctrl-click on a thumbnail still opens the file in a new tab directly. Deleting an attachment removes its file. Archiving a card or removing its board keeps the files, because both can be undone. To reclaim the space, use **Purge attachments** on an archived card or `topiary purge-attachments CARD_ID... --yes`. It deletes the card's folder and its attachment records, and it cannot be undone, even if you restore the card.
- Agents keep evidence as attachments too. A work run's prompt tells the agent to save screenshots and other generated files with `topiary attach CARD_ID FILE... --board ID` instead of reporting `/tmp` paths. The command reads each file as the agent's own user, uploads it through the normal attachment route (nothing leaves Topiary), and prints a markdown line such as `![before.png](/api/boards/…/cards/…/attachments/…)` to paste into the report. The report shows attached images inline and falls back to a link when a file is missing. Only Topiary's own attachment and chat-image URLs render as images; a local path in report text is never read. In a GitHub pull request body or comment, Topiary rewrites those relative links to plain text saying the file is kept in Topiary, because Topiary never publishes attachments to GitHub. On a GitHub pull request board, when the repository's agent instructions allow publishing pull request screenshots without asking, the prompt has the agent do that too, and the pull request draft copies the `https` links from its report. A work run's agent gets `TOPIARY_RUN_ID` in its environment, and `topiary attach` sends it, so Topiary records which run saved each file. The Review tab shows the files from the run under review above the diff, and its images open at natural size. Files saved before run IDs were recorded appear there, under **Linked in this run's report**, only when that run's report links them on the same card.
- Only one server can own a data directory, which it locks with `server.lock`. If the PID in the lock is no longer running, the next server takes over the lock.
- Before a start applies any migration, Topiary copies the database to `<data dir>/backups/topiary-<schema version>-<UTC time>.sqlite`, where the schema version is the database's `PRAGMA user_version`. The pending migrations run in one transaction, so if one fails none is applied, the database file is left as it was, and the server refuses to start with an error that names the copy. `topiary backup` takes a copy the same way at any time, even while the server runs, and prints its path. Only the newest five copies are kept. `topiary restore-backup FILE` replaces the database with a copy; stop the server first, since it refuses while the server holds the lock. It copies the current database to `backups/` before replacing it, and the next start migrates an older copy to the current schema.
- **Stop** ends a run and marks it Failed. Runs time out after their board's run time limit, 60 minutes by default.

A restart doesn't end card runs, so it never waits for them. This matters because approving a Topiary card changes Topiary's own server code. Each run's Pi belongs to a small shim (`server/pi-shim.mjs`) that Topiary starts detached in its own session. Under a systemd user service, the shim also gets its own transient scope, `topiary-run-<run id>.scope` in the service's slice, because restarting the service ends every process left in the service's cgroup. If `systemd-run` doesn't work there, Topiary logs a warning and a service restart ends runs as before. Chats, agent reviews and Git commands stay in the service, so a crash still cleans them up. The shim writes Pi's events to `<data dir>/runs/<run id>/events.jsonl` and Pi's exit to `exit.json` beside it, once nothing of Pi's process group is left. It also enforces the run's time limit, wrap-up message and cost limit from `run.json`, written when the run started, so they hold while no server is running.

```mermaid
sequenceDiagram
  participant S as dev supervisor or systemd
  participant B as Topiary server
  participant P as run shim and Pi
  Note over S: server file changes, an update,<br/>or systemctl --user restart
  S->>B: drain (or SIGTERM)
  B->>B: refuse new runs, pause pickup
  Note over B: agent reviews, pushes and runs<br/>still in Worktrunk hooks finish
  B->>S: drained, exits
  P->>P: keeps running, appends events
  S->>B: start with the new code
  B->>P: replay events.jsonl to the saved offset with effects off, then follow it
```

When the new server starts, it looks at each run still marked running. If the shim has exited, Pi exited while no server was reading, and the run finishes from the log and `exit.json` with the status it would have had, including a Stop sent before the restart. If the shim is still alive and its process start time matches the one recorded when the run started, the server replays the log up to the offset the old server had applied, without writing anything again, then applies the rest as it arrives. Each batch of events and its offset are written in one transaction, so no transcript line, turn or cost is lost or counted twice. Topiary checks the saved launch specification against its database and verifies the shim’s signed process and exit records. When the shim is gone, it ends any verified Pi group or run scope before scheduling a retry. If it cannot establish that the processes are gone, the card stays Interrupted for a person; no retry is queued. Before it follows or ends anything still running, Topiary checks that the run's launch record names the data directory the server uses. A server on a copy of another server's data can't show that, so it leaves those processes alone and marks the run Interrupted with the reason. The same happens if you move the data directory while a run is going. A run's time limit and wrap-up count from when it started, so a restart doesn't give it more time; once Pi has exited, neither applies, however long the shim takes to end a leftover tool.

On Windows, a run can't outlive the server: a restart waits for runs to finish, and stopping the server ends them.

If the server stops during an agent review anyway (a crash, or stopping `npm run dev`), the review is queued again when it starts. A second interruption of the same review leaves the card for you.

During a drain, Start still refuses cards with unfinished dependencies. An accepted start stays queued across restarts until it can run. If a dependency becomes unfinished after the start was queued, or the board's run limit fills up, the start waits without holding a slot. You can cancel it while it waits.

If the server crashes, the supervisor restarts it after 1 second, backing off to 30 seconds while it keeps failing. A file change restarts it immediately. Stopping `npm run dev` leaves card runs going; the next server picks them up.

The browser takes UI changes from a merge as hot updates, so the board and an open card stay where they were. When Vite has to reload the page instead, each tab reopens its own view, repository and open card.

## Logs

**Logs** in the sidebar (`g l`) shows the server's own console output: warnings, errors, and a debug line for each API request that fails. It keeps the last 5,000 lines in memory and starts empty after a restart. Every line also goes to `logs/topiary.log` in the data directory, rotated at 10 MB with 3 old files kept.

## Hosting on another machine

By default the server binds to 127.0.0.1 and only accepts local `Host` and `Origin` headers. To run it on an always-on box, put it on a private network such as Tailscale (Topiary has no login of its own):

```sh
topiary service install --host <tailnet IP>
```

Then add `TOPIARY_ALLOWED_HOSTS=topiary,topiary.example.ts.net` to `~/.config/topiary/topiary.env` and run `topiary service restart`.

`TOPIARY_HOST` is the bind address (prefer the tailnet IP). `TOPIARY_ALLOWED_HOSTS` lists extra hostnames, without ports, accepted in `Host` and `Origin`. From another machine, `TOPIARY_URL=topiary.example.ts.net TOPIARY_ALLOW_REMOTE=1 topiary ...` reaches it. Like the desktop and iOS apps, an address without a scheme tries HTTPS, then HTTP, and one without a port uses 4317. Repository paths and merges are on the server's disk.

### HTTPS on a tailnet

Browsers only allow notifications, service workers and installing the page as an app on HTTPS or localhost, so a server reached at `http://<tailnet IP>:4317` can't use them. `tailscale serve` adds HTTPS with the tailnet's own certificate, reachable only from the tailnet:

```sh
tailscale serve --bg --https=443 http://<tailnet IP>:4317
```

Then open `https://<machine>.<tailnet>.ts.net`. Add that name to `TOPIARY_ALLOWED_HOSTS`; Topiary accepts HTTPS origins for allowed hosts, so nothing else changes. Serve on a port Topiary isn't using: when `TOPIARY_HOST` is the tailnet IP, `--https=4317` collides with Topiary's own listener on that IP and the TLS handshake fails. `tailscale serve status` lists what is served, and `tailscale serve --https=443 off` removes it. The plain HTTP address keeps working for the CLI and the apps.

## Running as a service

`topiary service install` runs this checkout in the background: a systemd user service on Linux, or a launchd agent on macOS. It starts at login, restarts after a crash, and checks for updates every 2 minutes. It builds the UI first if `dist/` is missing. If the old service ran as Alice or Bakery, follow [Upgrading from Alice](upgrading-from-alice.md) first.

- Settings go in `~/.config/topiary/topiary.env`. Install creates the file once with `TOPIARY_SERVE_UI=1` and `TOPIARY_HOST` (`--host`, default `127.0.0.1`) and never overwrites.
- The service installs new releases. To follow every commit on `main` instead, set `TOPIARY_UPDATE_CHANNEL=main`. See [update channels](upgrading.md#a-service-updates-itself).
- To list recurring agent loops on Today, set `TOPIARY_LOOPS_COMMAND` to a command that prints their state, such as `sched --loops`. See [Loops](#loops).
- `topiary service restart` applies a changed env file. Like an update, it waits for agent reviews, chats and pull request work in progress; card runs keep going through it. It sends SIGUSR2 to the server process alone, found through the lock in its data directory.
- `status` and `logs` show the server's state and its last 200 log lines. `stop` and `uninstall` end every active run at once, card runs included, so they need `--yes`. They stop the server first, so no run can start meanwhile, then stop each card run's Pi and wait up to 30 seconds for it to exit; the next server to start records those runs as stopped. They use the data directory the running service was started with, which on macOS the server agent writes to `~/Library/Application Support/Topiary/service-data-dir` (in your account's home, whatever `HOME` the command runs with) each time it starts. Uninstall keeps the env file and the data directory.
- On Linux the service starts at login. To start it at boot and keep it running after logout, run `loginctl enable-linger`; install says so when it is off.
- The unit records where node, npm, `pi`, `wt`, `gh` and git are. After moving any of them, wait for active runs to finish, then run `topiary service stop --yes` followed by `topiary service install`. On macOS, rewriting the plist alone does not change the loaded server agent. `topiary doctor` fails while the recorded npm is missing.
- Install rewrites `~/.config/systemd/user/topiary.service`. Keep your own changes in drop-ins under `topiary.service.d/`.
- Windows has no `service` command yet. See [Windows](#windows) for running it there.

To keep a service up to date, see [Upgrading](upgrading.md#a-service-updates-itself).

## Loops

Today can list agent jobs that run on this machine's own timers, such as a nightly triage: when each last finished and runs next, whether it is running, failed or missed its run, and how many answers it waits for. Each opens a page with its schedule, instructions, limits script and past runs, where you can edit the instructions and schedule, pause or resume it, and start a run.

Set `TOPIARY_LOOPS_COMMAND` in the server's environment. It is split on spaces and runs without a shell, as the server's user, at most once a minute, when something asks for `GET /api/running/view`: Today, Nursery, `topiary running` or the Herdr panel. Restart the server after changing it. It prints `{"loops": [...]}` within 20 seconds, with the fields listed in [`server/loops.ts`](../server/loops.ts). Without the variable, nothing runs and the section isn't there.

For one loop's page, the server runs the same command with the loop's name after it, and then an action. A refusal exits with an error and says why on stderr, which the page shows. Each has 60 seconds.

| Arguments after the command | Does |
| --- | --- |
| `NAME` | Prints one loop as JSON, with the fields of `loopFacts` in [`shared/api.ts`](../shared/api.ts) |
| `NAME pause`, `NAME resume` | Stops or starts its timer |
| `NAME restart` | Turns on again what its off rule stopped |
| `NAME run` | Starts a run now and returns without waiting for it |
| `NAME schedule WHEN` | Sets a systemd calendar expression; an empty one restores the original |
| `NAME save HASH` | Replaces its instructions with stdin, only if they still have the hash that `NAME` printed |

## Windows

`topiary service` works only on Linux and macOS, and `npm run dev` doesn't start on Windows, because its script sets an environment variable in a way `cmd.exe` doesn't understand. Run a production server with `npm start` instead. In PowerShell, from the checkout:

```powershell
npx vite build                # builds the UI into dist
setx TOPIARY_SERVE_UI 1       # once; applies to terminals and tasks started after it
```

Then open a new terminal in the checkout, run `npm start`, and open http://127.0.0.1:4317. It uses the same port and data directory as a server on Linux or macOS, so run only one.

To start it at logon, create a Task Scheduler task with an **At log on** trigger. Its action starts `cmd.exe` with the arguments `/c npm start`, and its **Start in** folder is the checkout. After you update the checkout, stop the task, run `npx vite build` again, and start it.
