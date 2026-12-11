import { DrainingError, type Board, type Card } from "./board.js";
import { LifecycleRefusal } from "./lifecycle.js";
import { atRunCapacity } from "./repo-limits.js";
import { sendBackReason } from "./auto-review.js";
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
    // So does a reviewer send-back or a person's requested changes the run limit refused: the card is mid-review, and the
    // changes wait on its run.
    for (const { card, why } of this.board.listSlotQueuedStarts()) {
      // Approved or rejected meanwhile: nothing is left to start. Any claimed run already consumed the entry.
      if (!["ready", "failed", "review"].includes(card.status)) { this.board.cancelQueuedStart(card.id); continue; }
      // Same guard as /start: a revision must not run beside a pushed PR that waits on GitHub. The entry and the
      // requested changes stay until the checks finish.
      if (card.reviewWait === "github") continue;
      const repoBoard = this.board.boardForRepo(card.repo);
      // Its board was removed while it waited: nobody is looking at that board, so nothing should start there.
      if (!repoBoard) { this.board.cancelQueuedStart(card.id); continue; }
      // A dependency hold keeps the entry too (runs/I1, runs/I4): it starts once the dependencies are Done. Nothing is
      // claimed meanwhile, so it holds no slot and adds no attempt.
      if (card.blocked) continue;
      if ((repoBoard.autoPickupEnabled && atRunCapacity(repoBoard, this.board.runningCount(card.repo))) || this.board.atMachineCapacity()) continue;
      this.startWhenFree(card, (fresh, waited) => {
        if (waited && (!this.board.lifecycle.facts(card.id)?.queued?.untilSlot || !["ready", "failed", "review"].includes(fresh.status) ||
          fresh.blocked || fresh.reviewWait === "github" || !this.board.boardForRepo(fresh.repo))) return;
        try {
          this.worker.start(fresh, { kind: "queued", why });
        } catch (error) {
          // Capacity, a dependency, or another restart keeps the authorized start.
          if ((error instanceof LifecycleRefusal && error.wait) || error instanceof DrainingError) return;
          this.board.cancelQueuedStart(card.id);
          // A reviewer send-back that cannot start becomes a handoff, so the card's pull request carries the findings.
          const runId = this.board.listRuns(card.id)[0]?.id;
          if (why === sendBackReason && fresh.status === "review" && runId) this.board.handOffSendBack(runId, "no rerun could be started");
          this.board.noteCard(card.id, `Topiary could not start the queued attempt: ${error instanceof Error ? error.message : String(error)}. Run it again, or review it yourself.`);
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
