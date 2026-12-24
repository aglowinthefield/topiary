import { DrainingError, type Board, type Card } from "./board.js";
import { byPerson, LifecycleRefusal, queuedRefusal } from "./lifecycle.js";
import { atRunCapacity } from "./repo-limits.js";
import type { Worker } from "./worker.js";

// The database claim is the final concurrency/cap guard. This timer only chooses eligible Ready cards, and Review
// cards whose refused push, reviewer send-back or requested changes wait for a slot; it never resumes interrupted runs or restarts failed ones, which wait in their lanes without holding up other cards. Like the start
// limit, a reached cost budget only makes pickup wait; spend already running is never stopped. An agent review or automatic
// pull request waiting for an agent slot holds it against pickup (see autoStartRefusal), so finishing work goes first.
export class AutoPickup {
  private timer?: ReturnType<typeof setInterval>;
  private readonly waiting = new Set<string>();
  private stopped = false;
  constructor(private readonly board: Board, private readonly worker: Worker) {}
  start(): void {
    if (this.timer) return;
    this.stopped = false;
    this.timer = setInterval(() => this.tick(), 2000);
    this.tick();
  }
  shutdown(): void { if (this.timer) clearInterval(this.timer); this.timer = undefined; this.stopped = true; }

  /** Wait only on the held card, once across repeated ticks. A refused hold (such as a push) is tried next tick. */
  private startWhenFree(card: Card, start: (current: Card, waited?: true) => void): void {
    if (this.waiting.has(card.id)) return;
    if (!this.board.worktreeHeld(card.id)) { start(card); return; }
    this.waiting.add(card.id);
    void this.board.lifecycle.whenFree(card.id, "claim", () => {
      if (this.stopped || this.board.worktreeHeld(card.id)) return;
      const current = this.board.getCard(card.id);
      if (current?.attempts === card.attempts) start(current, true);
    }).catch(error => console.error(`[pickup] could not retry card ${card.id}: ${String(error)}`))
      .finally(() => this.waiting.delete(card.id));
  }

  tick(): void {
    if (this.stopped) return;
    // A refused push that hit the run limit goes first: the operator already asked for it by approving.
    for (const card of this.board.listWaitingHookFixes()) {
      // Its hook output stays recorded until the card's dependencies are Done, as a queued start does below.
      if (card.blocked) continue;
      this.startWhenFree(card, (fresh, waited) => {
        if (waited) {
          const source = this.board.getCiFeedback(card.id)?.source;
          if (fresh.status !== "review" || (source !== "push" && source !== "commit")) return;
        }
        try { this.worker.startHookFix(fresh); }
        catch (error) {
          this.board.noteCard(card.id, `Could not send the refused push's hook output to the agent: ${error instanceof Error ? error.message : String(error)}`);
        }
      });
    }
    // So does any start the run limit or a restart queued (P10), with the intent that queued it: a reviewer send-back, a
    // person's requested changes or start, a local conflict repair, or a restart's retry of a cut-off run.
    for (const { card, kind, why } of this.board.listSlotQueuedStarts()) {
      const queued = (current: Card) => { const facts = this.board.lifecycle.facts(current.id); return facts ? queuedRefusal(facts, kind) : "Card not found"; };
      // Its intent no longer applies (approved or closed meanwhile, say): nothing is left to start. A wait keeps the
      // entry: a pushed PR waiting on GitHub (as /start refuses), or unfinished dependencies (runs/I1, runs/I4), until
      // which nothing is claimed, so it holds no slot and adds no attempt.
      const refusal = queued(card);
      if (typeof refusal === "string") { this.board.cancelQueuedStart(card.id); continue; }
      if (refusal) continue;
      const repoBoard = this.board.boardForRepo(card.repo);
      // Its board was removed while it waited: nobody is looking at that board, so nothing should start there.
      if (!repoBoard) { this.board.cancelQueuedStart(card.id); continue; }
      // A person's start waits for the board's limit, never the machine's (runs/I3).
      if ((repoBoard.autoPickupEnabled && atRunCapacity(repoBoard, this.board.runningCount(card.repo))) || (!byPerson(kind) && this.board.atMachineCapacity())) continue;
      this.startWhenFree(card, (fresh, waited) => {
        if (waited && (queued(fresh) || !this.board.boardForRepo(fresh.repo))) return;
        try {
          this.worker.start(fresh, { kind, why, fromQueue: true });
        } catch (error) {
          // Capacity, a dependency, or another restart keeps the authorized start.
          if ((error instanceof LifecycleRefusal && error.wait) || error instanceof DrainingError) return;
          this.board.cancelQueuedStart(card.id);
          // A reviewer send-back that cannot start becomes a handoff, so the card's pull request carries the findings.
          const runId = this.board.listRuns(card.id)[0]?.id;
          if (kind === "send-back" && fresh.status === "review" && runId) this.board.handOffSendBack(runId, "no rerun could be started");
          this.board.noteCard(card.id, `Topiary could not start the queued attempt: ${error instanceof Error ? error.message : String(error)}. Move the card to Ready to try again, or review it yourself.`);
        }
      });
    }
    const pickupBoards = this.board.listBoards().filter(item => item.autoPickupEnabled);
    for (const repoBoard of pickupBoards) {
      const blocker = this.board.autoPickupBlocker(repoBoard);
      if (!blocker) continue;
      console.log(`[pickup ${repoBoard.repo}] paused: ${blocker}`);
      this.board.pauseAutoPickup(repoBoard.id, blocker);
    }
    if (!pickupBoards.length) return;
    // Finishing work waiting for an agent slot is counted once per tick, not once per board and card. Starting a card
    // only uses up slots, so the count stays right for the whole tick; each claim still counts afresh.
    const waiting = this.board.waitingForAgentSlot();
    // One candidate query per tick, after the pauses above, rather than one per board.
    const byBoard = new Map<string, ReturnType<Board["listAutoPickupCandidates"]>>();
    for (const item of this.board.listAutoPickupCandidates(waiting)) byBoard.set(item.board.id, [...byBoard.get(item.board.id) ?? [], item]);
    for (const [boardId, candidates] of byBoard) {
      for (const { card } of candidates) {
        // Read fresh each time: every start uses a slot and a daily start, and spend moves.
        const repoBoard = this.board.getBoard(boardId);
        if (!repoBoard?.autoPickupEnabled || this.board.autoStartRefusal(repoBoard, waiting)) break;
        this.startWhenFree(card, (fresh, waited) => {
          if (waited) {
            const current = this.board.getBoard(boardId);
            if (fresh.status !== "ready" || fresh.blocked || !current?.autoPickupEnabled || current.integrationError || this.board.autoStartRefusal(current)) return;
          }
          try {
            console.log(`[pickup ${repoBoard.repo}] starting card ${fresh.id.slice(0, 8)} "${fresh.title.slice(0, 60)}"`);
            this.worker.start(fresh, { kind: "pickup" });
          } catch (error) {
            if ((error instanceof LifecycleRefusal && error.wait) || error instanceof DrainingError) return;
            console.error(`[pickup ${repoBoard.repo}] could not start card ${fresh.id.slice(0, 8)}: ${String(error)}`);
            this.board.pauseAutoPickup(boardId, `Could not start ${fresh.title}: ${String(error)}`);
          }
        });
      }
    }
  }
}
