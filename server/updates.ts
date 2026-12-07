import { execFile } from "node:child_process";
import { execFileSync } from "./blocking.js";
import { cpSync, existsSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";

// Updates for a hosted Topiary checkout. A timer runs scripts/update.sh, which on the release channel (the default)
// records origin's latest published GitHub release (scripts/latest-release.mjs), and with TOPIARY_UPDATE_CHANNEL=main
// fetches origin/main. This lists what that brings in, plus anything merged into the checked-out main since the server
// started (approving a card merges it locally), so the UI can show a changelog, and on the release channel the
// release's published notes.
// An update that touches only the browser UI swaps the new build in at once. Anything the server process runs (its
// own files, the src modules it imports, dependencies, scripts) needs a restart, which the caller does after
// draining active runs; the timer installs those only while nothing is running.

export type { UpdateCommit, UpdateState } from "../shared/api.js";
import type { UpdateChannel, UpdateCommit, UpdateRelease, UpdateState } from "../shared/api.js";
type Release = UpdateRelease & { commit: string };
/** Installs the update: fast-forwards main to `target` (a commit) unless it already contains it, then builds. */
type Install = (target: string) => Promise<void>;

/** The channel TOPIARY_UPDATE_CHANNEL names: `main` opts in to every commit on origin/main, anything else follows releases. */
export function updateChannel(value: string | undefined): UpdateChannel {
  if (value === "main" || value === "release") return value;
  if (value) console.warn(`TOPIARY_UPDATE_CHANNEL=${value} is not "release" or "main"; following releases.`);
  return "release";
}

/** Runs `scripts/update.sh install <target>` (fast-forward, npm install, UI build into dist-next) in `root`. */
export const installScript = (root: string): Install => target => new Promise((done, fail) => {
  execFile("bash", ["scripts/update.sh", "install", target], { cwd: root, timeout: 10 * 60_000, maxBuffer: 16 * 1024 * 1024 }, (error, _stdout, stderr) => {
    if (!error) return done();
    const detail = stderr.trim().split("\n").slice(-5).join("\n") || error.message;
    fail(new Error(detail));
  });
});

export class Updates {
  private commits: UpdateCommit[] = [];
  private release: UpdateRelease | null = null;
  private installing = false;
  private error: string | null = null;
  private restart = false;
  // The commit the server process started on: its code. Changes since then decide whether an install restarts.
  private serverHead: string | null;
  // The commit the installed build is at: the one the served UI was built from, or serverHead when that is unknown.
  // It trails HEAD after local merges, and after an install that fast-forwarded but failed to build.
  private installedHead: string | null;
  // Files the running server loads, read once at startup.
  private serverFiles: Set<string>;
  // The pending target whose automatic UI install failed, so the timer does not rebuild it every tick.
  private failedTarget: string | null = null;
  // Where scripts/latest-release.mjs records the latest published release.
  private releaseFile: string | null;

  constructor(
    private root: string,
    private channel: UpdateChannel,
    private install: Install,
    private onInstalled: () => void,
    private onUiInstalled: () => void = () => promoteStagedUi(root, { keepOldAssets: true }),
  ) {
    this.serverHead = this.revParse("updates.constructor.rev-parse", "HEAD");
    this.installedHead = this.builtCommit();
    this.serverFiles = serverModules(root);
    try { this.releaseFile = this.git("updates.constructor.git-path", "rev-parse", "--path-format=absolute", "--git-path", "topiary-release.json"); } catch { this.releaseFile = null; }
  }

  get state(): UpdateState {
    return { channel: this.channel, commits: this.commits, release: this.release, installing: this.installing, error: this.error, restart: this.restart, ui: this.installedHead };
  }

  /**
   * Re-reads the pending commits: those on the channel's upstream that the checked-out main lacks, and those merged
   * into main since the server started, plus the latest release's notes until its build is installed. Only `main`
   * checkouts update.
   */
  refresh(): void {
    try {
      if (this.git("updates.refresh.rev-parse", "rev-parse", "--abbrev-ref", "HEAD") !== "main") { this.commits = []; this.release = null; this.restart = false; return; }
      const release = this.latestRelease();
      const upstream = this.upstream(release);
      // Newest first: what the upstream would bring in, then what was merged locally since startup. Merge commits are
      // left out: approving a card adds a "Merge card:" commit on top of the card's own, which would list it twice.
      const ranges = [upstream && `HEAD..${upstream}`, this.installedHead && `${this.installedHead}..HEAD`];
      const log = ranges.filter((range): range is string => !!range).map(range => this.git("updates.refresh.log", "log", "--no-merges", "--format=%h%x09%s", range)).filter(Boolean).join("\n");
      // A reworked card lands one commit per attempt under the same subject; list it once, under the newest.
      const seen = new Set<string>();
      this.commits = (log ? log.split("\n") : []).flatMap(line => {
        const [sha, ...rest] = line.split("\t");
        const subject = rest.join("\t");
        if (seen.has(subject)) return [];
        seen.add(subject);
        return [{ sha, subject }];
      });
      // Pending until the installed build contains it, not just main: an install that fails after its fast-forward
      // leaves the release to retry, and its notes stay up.
      const installed = this.installedHead ?? "HEAD";
      this.release = release && !this.contains(installed, release.commit) ? { tag: release.tag, notes: release.notes } : null;
      this.restart = this.commits.length > 0 && this.needsRestart(this.buildTarget(upstream));
    } catch (error) {
      this.commits = [];
      this.release = null;
      this.restart = false;
      console.warn(`Update check failed: ${error instanceof Error ? error.message : error}`);
    }
  }

  /**
   * The update timer's tick: re-reads what is pending and installs it straight away when it is UI-only, or when
   * `idle` says nothing is running. A restart while work runs would pause new runs until it drains, so that waits
   * for someone to ask. A failed automatic install is not retried until something new lands.
   */
  async poll(idle = false): Promise<void> {
    if (this.installing) return;
    this.refresh();
    if (this.commits.length === 0 || (this.restart && !idle)) return;
    if (this.target() === this.failedTarget) return;
    await this.apply();
    // Read after the attempt: a fast-forward can land before the build fails.
    if (this.error) this.failedTarget = this.target();
  }

  /**
   * Installs pending commits. A UI-only install swaps the new build in and is done; otherwise `onInstalled` drains
   * and restarts. Throws right away when nothing is pending, so the API can answer 400.
   */
  apply(): Promise<void> {
    if (this.installing) return Promise.resolve();
    this.refresh();
    if (this.commits.length === 0) throw new Error("Already up to date");
    this.installing = true;
    this.error = null;
    return this.run();
  }

  private async run(): Promise<void> {
    try {
      await this.install(this.buildTarget(this.upstream()));
    } catch (error) {
      this.installing = false;
      this.error = error instanceof Error ? error.message : String(error);
      console.error(`Update failed: ${this.error}`);
      return;
    }
    const count = `${this.commits.length} commit${this.commits.length === 1 ? "" : "s"}`;
    // Decide on what actually landed, not on what refresh() saw before the install.
    if (this.needsRestart("HEAD")) {
      console.log(`Installed update (${count}); restarting once active runs finish.`);
      this.onInstalled();
      return;
    }
    try {
      this.onUiInstalled();
    } catch (error) {
      this.installing = false;
      this.error = error instanceof Error ? error.message : String(error);
      console.error(`UI update failed: ${this.error}`);
      return;
    }
    this.installedHead = this.builtCommit();
    this.installing = false;
    console.log(`Installed UI-only update (${count}); no restart needed.`);
    this.refresh();
  }

  /** Whether moving from the running server's commit to `target` changes anything the server process loads. */
  private needsRestart(target: string): boolean {
    if (!this.serverHead) return true;
    const changed = this.git("updates.needsRestart.diff", "diff", "--name-only", this.serverHead, target).split("\n").filter(Boolean);
    return changed.some(path => !uiOnly(path, this.serverFiles));
  }

  /** What an install would land on: the channel's upstream and the checked-out HEAD. */
  private target(): string { return `${this.upstream() ?? ""}:${this.revParse("updates.target.rev-parse", "HEAD") ?? ""}`; }

  /**
   * The commit the channel installs: the fetched origin/main, or on the release channel the commit the latest
   * published release's tag points at on origin, so a release install never moves onto a commit no release names.
   */
  private upstream(release = this.latestRelease()): string | null {
    if (this.channel === "main") return this.revParse("updates.upstream.rev-parse", "refs/remotes/origin/main");
    return release?.commit ?? null;
  }

  /**
   * The commit an install builds: the upstream, unless main already contains it (an older release, or only local
   * merges pending), and then main as it is.
   */
  private buildTarget(upstream: string | null): string {
    return upstream && !this.contains("HEAD", upstream) ? upstream : "HEAD";
  }

  /** The latest published release on the release channel, as scripts/latest-release.mjs recorded it, once its commit is here. */
  private latestRelease(): Release | null {
    if (this.channel !== "release" || !this.releaseFile || !existsSync(this.releaseFile)) return null;
    const { tag, commit, notes } = JSON.parse(readFileSync(this.releaseFile, "utf8"));
    const found = typeof tag === "string" && typeof commit === "string" ? this.revParse("updates.latestRelease.rev-parse", `${commit}^{commit}`) : null;
    return found ? { tag, commit: found, notes: typeof notes === "string" ? notes : "" } : null;
  }

  /**
   * The commit the served UI was built from: scripts/update.sh install writes it to `.build-commit` in the build. A UI
   * built another way (by hand, or by `topiary service install`) has none when the server first starts on it, and is
   * taken to be built from HEAD. That is recorded in the build, so an install that later fast-forwards main but fails
   * to build doesn't pass for installed after a restart.
   */
  private builtCommit(): string | null {
    const file = join(this.root, "dist", ".build-commit");
    let stamp = "";
    try { stamp = readFileSync(file, "utf8").trim(); } catch { /* no stamp yet */ }
    const built = stamp && this.revParse("updates.builtCommit.rev-parse-stamp", `${stamp}^{commit}`);
    if (built) return built;
    const head = this.revParse("updates.builtCommit.rev-parse-head", "HEAD");
    if (head && existsSync(join(this.root, "dist"))) {
      try { writeFileSync(file, `${head}\n`); } catch (error) { console.warn(`Could not record the UI build's commit: ${error instanceof Error ? error.message : error}`); }
    }
    return head;
  }

  /** Whether `commit` contains `ancestor`. */
  private contains(commit: string, ancestor: string): boolean {
    try { this.git("updates.contains.merge-base", "merge-base", "--is-ancestor", ancestor, commit); return true; } catch { return false; }
  }

  private revParse(site: string, ref: string): string | null {
    try { return this.git(site, "rev-parse", "--verify", "-q", ref); } catch { return null; }
  }

  private git(site: string, ...args: string[]): string {
    return execFileSync(site, "git", ["-C", this.root, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  }
}

/**
 * Moves the UI that `scripts/update.sh install` built into `dist-next` over `dist`. The install builds there so the
 * draining server keeps serving the UI that matches its API; a new UI on the old server sends calls to routes the old
 * server lacks, which answer 404 until the restart. Call once at startup, holding the data directory lock.
 */
export function promoteStagedUi(root: string, { keepOldAssets = false } = {}): boolean {
  const staged = join(root, "dist-next");
  if (!existsSync(staged)) return false;
  const dist = join(root, "dist"), old = join(root, "dist-old");
  // Pages still open on the old UI lazy-load chunks by hashed name; a live swap keeps them so those pages still work
  // until they reload. Names are content hashes, so nothing in the new build is overwritten. A restart drops them.
  if (keepOldAssets && existsSync(join(dist, "assets"))) cpSync(join(dist, "assets"), join(staged, "assets"), { recursive: true, force: false });
  rmSync(old, { recursive: true, force: true });
  if (existsSync(dist)) renameSync(dist, old);
  renameSync(staged, dist);
  rmSync(old, { recursive: true, force: true });
  return true;
}

// Paths that never reach the server process: the browser UI and its build inputs, plus files nothing runs (tests,
// docs, the desktop and iOS shells). A src file is UI-only unless the server imports it.
const uiPaths = [/^src\//, /^public\//, /^assets\//, /^tests\//, /^docs\//, /^desktop\//, /^ios\//, /^src-tauri\//, /^index\.html$/, /^vite\.config\.ts$/, /^components\.json$/, /^[^/]+\.md$/];

function uiOnly(path: string, serverFiles: Set<string>): boolean {
  return !serverFiles.has(path) && uiPaths.some(pattern => pattern.test(path));
}

/** Repo-relative paths of every module reachable from server/index.ts through relative imports. */
export function serverModules(root: string, entry = "server/index.ts"): Set<string> {
  const seen = new Set<string>();
  const queue = [resolve(root, entry)];
  while (queue.length) {
    const file = queue.pop()!;
    // Forward slashes on every platform, matching the paths `git diff --name-only` reports.
    const path = relative(root, file).split(sep).join("/");
    if (seen.has(path) || !existsSync(file)) continue;
    seen.add(path);
    const source = readFileSync(file, "utf8");
    for (const [, specifier] of source.matchAll(/(?:from|import|import\()\s*["'](\.{1,2}\/[^"']+)["']/g)) {
      const base = resolve(dirname(file), specifier);
      const stem = base.replace(/\.(js|mjs|cjs)$/, "");
      const found = [base, `${stem}.ts`, `${stem}.tsx`, `${stem}.mts`, join(base, "index.ts")].find(candidate => statSync(candidate, { throwIfNoEntry: false })?.isFile());
      if (found) queue.push(found);
    }
  }
  return seen;
}
