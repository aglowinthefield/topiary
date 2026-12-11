import type { Board, Card, Run } from "./board.js";
import { CommitHookError, PushHookError, type Integration } from "./integration.js";
import { withCurrentTitleRules, type PullRequestDraft } from "./pr-draft.js";
import type { ActiveWork } from "./metrics.js";
import { loopGuards } from "./repo-limits.js";
import { redact, redactValue } from "./secrets.js";

export type { HookCheck, ReadinessProgress } from "../shared/api.js";
import type { HookCheck, ReadinessProgress } from "../shared/api.js";
type Stored = { draft?: PullRequestDraft; hooks?: HookCheck };
type Job = { runId: string; abort: AbortController; progress: ReadinessProgress; draft?: Promise<PullRequestDraft>; hooks?: Promise<void>; hookState?: HookCheck };
/** A draft from its request until its promise settles: when its agent started (null while it waits for a slot) and its latest step. */
type DraftState = { cardId: string; since: number | null; step: string };
type PendingDraft = DraftState & { repo: string; title: string };
type SlotWaiter = { key: string; start: () => void; drop: (error: Error) => void };

/** Hook failures in a row sent back to the agent from Review before Topiary leaves the next one for a person. */
const maxHookSendBacks = loopGuards.hookSendBacks;
/** Drafts written at once, so a restart with many cards in Review does not start dozens of Pi processes. */
const draftConcurrency = 2;
const draftSlotKey = (runId: string) => `readiness-draft:${runId}`;

/**
 * Gets github-pr cards ready to open their pull request while the operator reviews them, so Approve only pushes.
 * When a run reaches Review it drafts the PR title and body and runs the repository's commit and pre-push hooks on
 * the work (see `Integration.checkHooks`), one card at a time per repository. Both results are stored per run.
 * A refused commit or pre-push hook goes back to the agent right away, up to `maxHookSendBacks` times in a row.
 * Boards with auto-review or automatic pull requests push at Review anyway, so only their draft is shared, on demand.
 */
export class Readiness {
  private jobs = new Map<string, Job>();
  private repoQueues = new Map<string, Promise<void>>();
  private drafting = 0;
  /** Drafts from their request until their agent has exited; see `drafts` and `activeWork`. */
  private pendingDrafts = new Set<PendingDraft>();
  private draftWaiters: (() => void)[] = [];
  /** Each card's latest draft, so a draft for a newer attempt waits until the one it replaces has stopped. */
  private cardDrafts = new Map<string, Promise<PullRequestDraft>>();
  /** Drafts written at Review that wait for a machine agent slot, oldest first; see `agentSlot`. */
  private slotWaiters: SlotWaiter[] = [];
  private slotTimer?: ReturnType<typeof setInterval>;
  /** Drafts and hook checks under way, which a restart drain waits for; each resolves when its work ends. */
  private working = new Set<Promise<void>>();
  private draining = false;
  constructor(private board: Board, private integration: Integration, private deps: {
    /** `signal` aborts when a newer attempt replaces the run. It should stop the drafting agent, and the promise settle only once the agent has exited. */
    draft: (card: Card, run: Run, onProgress: (step: string) => void, signal: AbortSignal) => Promise<PullRequestDraft>;
    /** Sends a refused hook's output to the agent as a new run. False when no run can start yet. */
    sendBack: (card: Card, error: PushHookError | CommitHookError) => boolean;
  }) {}

  /** Counts work toward a restart drain until the returned function is called. */
  private begin(): () => void {
    let end!: () => void;
    const work = new Promise<void>(resolve => { end = resolve; });
    this.working.add(work);
    return () => { this.working.delete(work); end(); };
  }
  /** Drafts and hook checks under way, which a restart waits for. Queued ones are not: the next server starts them. */
  get activeCount(): number { return this.working.size; }
  /**
   * For a restart: starts nothing more and resolves once the drafts and hook checks under way have finished. Drafts
   * waiting for an agent slot are dropped, and queued hook checks don't start; the next server prepares the card again.
   */
  async drain(): Promise<void> {
    this.draining = true;
    for (const waiter of this.slotWaiters.splice(0)) {
      this.board.releaseAgentSlot(waiter.key);
      waiter.drop(new Error("Topiary is restarting; the next server drafts this pull request"));
    }
    while (this.working.size) await Promise.all(this.working);
  }

  private latest(card: Card): Run | undefined {
    const run = this.board.listRuns(card.id)[0];
    return run?.status === "review" && card.status === "review" ? run : undefined;
  }
  private stored(runId: string): Stored {
    try { return JSON.parse(this.board.getReadiness(runId) ?? "{}") as Stored; } catch { return {}; }
  }
  /** The draft and hook output are shown at Approve, so they are redacted before they are kept. */
  private save(run: Run, change: Stored): void {
    this.board.setReadiness(run.id, run.cardId, JSON.stringify({ ...this.stored(run.id), ...redactValue(change) }));
  }
  private job(card: Card, run: Run): Job {
    let job = this.jobs.get(card.id);
    if (job?.runId !== run.id) {
      job?.abort.abort();
      job = { runId: run.id, abort: new AbortController(), progress: { startedAt: Date.now(), steps: [] } };
      this.jobs.set(card.id, job);
    }
    return job;
  }
  private step(job: Job, text: string): void {
    job.progress.steps.push({ at: Date.now(), text: redact(text) });
    if (job.progress.steps.length > 200) job.progress.steps.shift();
  }
  /** Which parts a card gets at Review: none off github-pr boards, and no hooks where something pushes on its own. */
  private wants(card: Card, run: Run): { draft: boolean; hooks: boolean } {
    const repoBoard = this.board.boardForRepo(card.repo);
    if (repoBoard?.integration !== "github-pr" || card.prOverrideUrl || run.ciFix || card.prPushedRunId === run.id || !run.worktree)
      return { draft: false, hooks: false };
    if (repoBoard.autoReviewEnabled || repoBoard.autoPullRequestEnabled) return { draft: false, hooks: false };
    // An open PR keeps its title and body, so Approve needs no draft for it.
    return { draft: !(card.prUrl && card.prState === "OPEN"), hooks: true };
  }

  /** Starts whatever the card's Review run still lacks. Safe to call again; finished parts are not redone. */
  prepare(card: Card): void {
    const run = this.latest(card);
    if (!run || this.draining) return;
    const wants = this.wants(card, run), stored = this.stored(run.id);
    if (!wants.draft && !wants.hooks) return;
    const job = this.job(card, run);
    if (wants.draft && !stored.draft && !job.draft) this.startDraft(card, run, job, true);
    if (wants.hooks && !stored.hooks && !job.hooks) this.startHooks(card, run, job);
  }

  /**
   * The PR title and body for the card's Review run: the stored draft, the one being written, or a new one. A draft
   * the agent could not write is returned but not kept, so the next request tries again.
   */
  /**
   * The title and body an automatic push sends. An open pull request keeps its own (Integration.openPullRequest), so it
   * needs no draft, and a draft's title problem cannot hold its push.
   */
  pushDraft(card: Card): Promise<Pick<PullRequestDraft, "title" | "body" | "problem">> {
    if (card.prUrl && card.prState === "OPEN") return Promise.resolve({ title: card.title, body: card.body, problem: "" });
    return this.draft(card);
  }

  draft(card: Card): Promise<PullRequestDraft> {
    const run = this.board.listRuns(card.id)[0];
    if (!run) return Promise.reject(new Error("The card has no run to open a pull request for"));
    // Only an agent's draft or a problem-free one is kept, so its problem is recomputed from the rules on main now.
    const stored = this.stored(run.id).draft;
    if (stored) return Promise.resolve(run.worktree ? withCurrentTitleRules(stored, run.worktree) : stored);
    const job = this.job(card, run);
    // Someone needs it now, so a draft waiting for an agent slot starts: like a person's run, it counts but is not refused.
    if (job.draft) this.startWaiting(draftSlotKey(run.id));
    return job.draft ?? this.startDraft(card, run, job);
  }

  /**
   * A draft written at Review with nobody waiting on it (`background`) runs Pi like any agent, so it waits for a machine
   * agent slot and holds it until it settles, and pickup leaves it a free one. One someone asks for starts at once: the
   * agent reviewer and automatic pull requests already hold a slot, and a person is never refused.
   */
  private startDraft(card: Card, run: Run, job: Job, background = false): Promise<PullRequestDraft> {
    const slot = background ? draftSlotKey(run.id) : undefined;
    const previous = this.cardDrafts.get(card.id);
    const pending = (async () => {
      // Kept apart from the job, which a new attempt replaces while this draft still runs or waits for its slot.
      const state: PendingDraft = { cardId: card.id, repo: card.repo, title: card.title, since: null, step: "" };
      this.pendingDrafts.add(state);
      try {
        // Queued before anything awaits, so a request for the draft (`draft`) or a new attempt (`cancel`) finds it.
        const slotted = slot ? this.agentSlot(slot, job.abort.signal) : undefined;
        slotted?.catch(() => {});
        // A replaced draft keeps its slot and its Running now series until its agent exits, so a card never shows two.
        await previous?.catch(() => {});
        await slotted;
        try {
          await this.draftSlot();
          const { signal } = job.abort;
          let end: (() => void) | undefined;
          try {
            if (signal.aborted) throw new Error("A newer attempt replaced this run before its draft started");
            const fresh = this.board.getCard(card.id);
            if (slot && (!fresh || this.latest(fresh)?.id !== run.id)) throw new Error("The card moved on before its pull request draft started");
            // A draft nobody asked for is left to the next server once a restart has begun.
            if (slot && this.draining) throw new Error("Topiary is restarting; the next server drafts this pull request");
            end = this.begin();
            state.since = Date.now();
            // An agent's draft can quote anything it saw, so it is redacted before it is kept or shown.
            const draft = redactValue(await this.deps.draft(card, run, text => { state.step = text; this.step(job, text); }, signal));
            if (draft.source === "agent" || !draft.problem) this.save(run, { draft });
            return draft;
          } finally { end?.(); this.releaseDraftSlot(); }
        } finally { if (slot) this.board.releaseAgentSlot(slot); }
      } finally { this.pendingDrafts.delete(state); }
    })();
    job.draft = pending;
    this.cardDrafts.set(card.id, pending);
    const done = () => { if (this.cardDrafts.get(card.id) === pending) this.cardDrafts.delete(card.id); };
    pending.then(done, done);
    // A failed or unkept draft is retried by the next request.
    pending.then(draft => { if (job.draft === pending && draft.source === "card" && draft.problem) job.draft = undefined; },
      () => { if (job.draft === pending) job.draft = undefined; });
    return pending;
  }
  /** The drafts being written now (not those waiting for a slot), for the metrics' Running now table. */
  get activeWork(): ActiveWork[] {
    return [...this.pendingDrafts].flatMap(({ cardId, repo, title, since }) => since === null ? [] : [{ kind: "pr_draft" as const, repo, cardId, title, startedAt: since }]);
  }
  private async draftSlot(): Promise<void> {
    if (this.drafting < draftConcurrency) { this.drafting++; return; }
    await new Promise<void>(resolve => this.draftWaiters.push(resolve));
  }
  private releaseDraftSlot(): void {
    const next = this.draftWaiters.shift();
    if (next) next(); else this.drafting--;
  }
  /** Takes a machine agent slot for `key`, or queues for one; a new attempt on the card drops it from the queue. */
  private agentSlot(key: string, signal: AbortSignal): Promise<void> {
    if (!this.board.atMachineCapacity()) { this.board.holdAgentSlot(key); return Promise.resolve(); }
    this.board.queueForAgentSlot(key);
    return new Promise<void>((resolve, reject) => {
      const waiter: SlotWaiter = { key, start: resolve, drop: reject };
      this.slotWaiters.push(waiter);
      signal.addEventListener("abort", () => {
        if (!this.slotWaiters.includes(waiter)) return;
        this.slotWaiters = this.slotWaiters.filter(item => item !== waiter);
        this.board.releaseAgentSlot(key);
        reject(new Error("A new attempt started before the pull request draft could"));
      }, { once: true });
      // Slots free when runs and reviews finish, which nothing here hears about, so the queue looks every second.
      this.slotTimer ??= setInterval(() => {
        try { this.startWaiting(); } catch (error) { console.error(`Could not start a waiting pull request draft: ${String(error)}`); }
      }, 1000);
      this.slotTimer.unref?.();
    });
  }
  /** Starts waiting drafts while agent slots are free, and `now` (a draft someone asked for) whether or not one is. */
  private startWaiting(now?: string): void {
    const start = (waiter: SlotWaiter) => {
      this.slotWaiters = this.slotWaiters.filter(item => item !== waiter);
      this.board.holdAgentSlot(waiter.key);
      waiter.start();
    };
    const asked = now && this.slotWaiters.find(item => item.key === now);
    if (asked) start(asked);
    while (this.slotWaiters.length && !this.board.atMachineCapacity()) start(this.slotWaiters[0]);
    if (!this.slotWaiters.length && this.slotTimer) { clearInterval(this.slotTimer); this.slotTimer = undefined; }
  }

  private startHooks(card: Card, run: Run, job: Job): void {
    job.hookState = { state: "queued", candidate: null, detail: "" };
    const previous = this.repoQueues.get(card.repo) ?? Promise.resolve();
    const current = previous.then(() => this.checkHooks(card.id, run, job));
    job.hooks = current;
    const tail = current.catch(() => {});
    this.repoQueues.set(card.repo, tail);
    void tail.then(() => { if (this.repoQueues.get(card.repo) === tail) this.repoQueues.delete(card.repo); });
  }
  private async checkHooks(cardId: string, run: Run, job: Job): Promise<void> {
    const card = this.board.getCard(cardId);
    // Approve took over while this waited in the queue, or a new attempt started. Once a restart has begun the check
    // is left to the next server.
    if (job.abort.signal.aborted || job.hookState?.state !== "queued" || !card || this.latest(card)?.id !== run.id || this.draining) return;
    const end = this.begin();
    try { await this.runHooks(card, cardId, run, job); } finally { end(); }
  }
  private async runHooks(card: Card, cardId: string, run: Run, job: Job): Promise<void> {
    job.hookState = { state: "running", candidate: null, detail: "" };
    let result: HookCheck;
    try {
      const checked = await this.integration.checkHooks(card, job.abort.signal, text => this.step(job, text));
      result = { state: checked.state, candidate: checked.candidate, detail: checked.detail };
      this.step(job, checked.state === "passed" ? "The pre-push hook passed; Approve pushes without running it again" : "Could not run the pre-push hook here; Approve runs it");
    } catch (error) {
      if (job.abort.signal.aborted) return;
      const message = error instanceof Error ? error.message : String(error);
      if (!(error instanceof PushHookError) && !(error instanceof CommitHookError)) {
        result = { state: "unchecked", candidate: null, detail: message };
        // Only a failed commit is news: a worktree Topiary cannot inspect says so on Approve anyway.
        if (/^diff failed|uncommitted changes after/.test(message)) this.board.noteCard(cardId, `Topiary could not get this card's commit ready to push at Review, so Approve runs the hooks itself: ${message.slice(0, 1500)}`);
      } else {
        const hook = error instanceof PushHookError ? "push" : "commit";
        const name = hook === "push" ? "The pre-push hook" : "The repository's commit hook";
        result = { state: "failed", candidate: error instanceof PushHookError ? error.sha : null, detail: message, hook, sentBack: false };
        this.step(job, hook === "push" ? "The pre-push hook refused the commit" : "A commit hook refused the card's work, so nothing was committed");
        // No run can start during a restart, so the refusal is not kept: the next server checks again and sends it back.
        if (this.draining) return;
        const streak = this.sendBackStreak(cardId, run.id);
        if (streak >= maxHookSendBacks) {
          this.board.noteCard(cardId, `${name} refused this attempt at Review too. Topiary already sent it back ${streak} times in a row, so a person decides now; Approve shows the output.`);
        } else {
          result.sentBack = true;
          this.save(run, { hooks: result });
          job.hookState = result;
          try {
            if (!this.deps.sendBack(card, error)) this.board.noteCard(cardId, `${name} refused this attempt at Review. Its output goes to the agent once a run can start.`);
          } catch (sendError) {
            this.board.noteCard(cardId, `${name} refused this attempt at Review, and Topiary could not send it back to the agent: ${sendError instanceof Error ? sendError.message : String(sendError)}`);
          }
          return;
        }
      }
    }
    const fresh = this.board.getCard(cardId);
    if (!fresh || this.latest(fresh)?.id !== run.id) return;
    this.save(run, { hooks: result });
    job.hookState = result;
  }
  /** Runs before `runId`, newest first, whose refused hook went back to the agent from Review. */
  private sendBackStreak(cardId: string, runId: string): number {
    let streak = 0;
    for (const run of this.board.listRuns(cardId).filter(item => item.id !== runId)) {
      if (!this.stored(run.id).hooks?.sentBack) break;
      streak++;
    }
    return streak;
  }

  /**
   * For Approve: waits for a hook check already running on the card, then returns the commit whose pre-push hook
   * passed, or null. A check still queued behind another card is dropped, since Approve runs the hooks itself.
   */
  async passedCommit(cardId: string): Promise<string | null> {
    const card = this.board.getCard(cardId), run = card && this.latest(card);
    if (!run) return null;
    const job = this.jobs.get(cardId);
    if (job?.runId === run.id && job.hookState?.state === "queued") {
      job.hookState = { state: "unchecked", candidate: null, detail: "Approve ran before the check started" };
      return null;
    }
    if (job?.runId === run.id && job.hooks) await job.hooks.catch(() => {});
    const hooks = this.stored(run.id).hooks;
    return hooks?.state === "passed" ? hooks.candidate : null;
  }

  /** The pull request drafts being written now, each with its latest step (see `progressLine`), and those waiting for a slot (`since` null). */
  drafts(): DraftState[] { return [...this.pendingDrafts].map(({ cardId, since, step }) => ({ cardId, since, step })); }
  /** What the PR dialog shows: the steps so far, and the hook check (in progress or stored). */
  status(cardId: string): { progress: ReadinessProgress; hooks: HookCheck | null } {
    const card = this.board.getCard(cardId), run = card && this.board.listRuns(cardId)[0];
    const job = this.jobs.get(cardId);
    const live = job && run && job.runId === run.id ? job : undefined;
    const hooks = (run && this.stored(run.id).hooks) ?? live?.hookState ?? null;
    return { progress: live?.progress ?? { startedAt: 0, steps: [] }, hooks };
  }

  /** A new attempt started on the card: stop its hook check, which would race the agent in the worktree. */
  cancel(cardId: string): void {
    const job = this.jobs.get(cardId);
    if (!job) return;
    job.abort.abort();
    this.jobs.delete(cardId);
  }
}
