import type {
  AutoReviewJob,
  Card,
  CardEvent,
  CloseReason,
  Run,
} from "./board.js";

const closeReasonLabels: Record<CloseReason, string> = {
  duplicate: "Duplicate",
  "wrong-approach": "Wrong approach",
  "not-needed": "Not needed",
  superseded: "Superseded",
  other: "Other",
};

export type { CardHistoryEntry } from "../shared/api.js";
import type { CardHistoryEntry } from "../shared/api.js";
import { reviewFindings } from "../shared/findings.js";

/**
 * A card's history: when it was created, every status change with its reason, notes such as a failed restart, and the
 * agent reviewer's verdicts, with the findings a review asked for beside its reason (`reviews` come from
 * `listAutoReviewJobs`, which redacts them). Status changes were only recorded from card_events onward, so runs that
 * started before the card's first recorded event are rebuilt from the runs table instead.
 */
export function cardHistory(
  card: Card,
  events: CardEvent[],
  runs: Run[],
  reviews: AutoReviewJob[],
): CardHistoryEntry[] {
  const entries: CardHistoryEntry[] = [
    { at: card.createdAt, from: null, to: null, text: "Card created" },
  ];
  for (const event of events) {
    const why = event.closeReason
      ? [`Reason: ${closeReasonLabels[event.closeReason]}`, event.closeNote]
          .filter(Boolean)
          .join("\n")
      : undefined;
    entries.push({
      at: event.at,
      from: event.fromStatus,
      to: event.toStatus,
      text: event.reason || "Status changed",
      ...(why ? { detail: why } : {}),
    });
  }
  const recordedSince = events[0]?.at;
  for (const run of runs) {
    if (recordedSince && run.startedAt >= recordedSince) continue;
    entries.push({
      at: run.startedAt,
      from: null,
      to: "running",
      text: `Attempt ${run.attempt} started${run.startedBy === "auto" ? " by auto-pickup" : ""}`,
    });
    if (!run.finishedAt || run.status === "running") continue;
    const text =
      run.status === "review"
        ? `Attempt ${run.attempt} finished; waiting for review`
        : run.status === "interrupted"
          ? `Attempt ${run.attempt} was interrupted`
          : `Attempt ${run.attempt} failed`;
    entries.push({
      at: run.finishedAt,
      from: null,
      to: run.status,
      text,
      detail: run.error ?? undefined,
    });
  }
  const attempts = new Map(runs.map((run) => [run.id, run.attempt]));
  for (const review of reviews) {
    // A hand-off repeated for a later attempt was no review; the card's note says it was kept.
    if (review.reusedFrom) continue;
    const attempt = attempts.get(review.runId),
      of = attempt ? ` of attempt ${attempt}` : "";
    if (review.state === "running") {
      entries.push({
        at: review.startedAt,
        from: null,
        to: null,
        text: `Agent review${of} started`,
        detail: review.details || undefined,
      });
      continue;
    }
    const at = review.finishedAt ?? review.startedAt;
    if (review.state === "merged") {
      entries.push({
        at,
        from: null,
        to: null,
        text: `Agent reviewer approved attempt ${attempt ?? "?"} and Topiary merged it`,
        detail: review.details || undefined,
      });
      continue;
    }
    if (review.state === "approved") {
      entries.push({
        at,
        from: null,
        to: null,
        text: `Agent reviewer approved attempt ${attempt ?? "?"}; merging is up to you`,
        detail: review.details || undefined,
      });
      continue;
    }
    // A person approving a hand-off moves it to pull_request too (Board.resolveHandoff); the agent approved only when its
    // verdict says so, or, on a review older than saved verdicts, when it left no hand-off.
    const handedOff = review.verdict
      ? review.verdict !== "approve"
      : review.handoff !== "";
    if (review.state === "pull_request" && !handedOff) {
      entries.push({
        at,
        from: null,
        to: null,
        text: `Agent reviewer approved attempt ${attempt ?? "?"} and Topiary opened its pull request`,
        detail: review.details || undefined,
      });
      continue;
    }
    const sentBack = review.details.startsWith(
        "Sent back to the implementer: ",
      ),
      findings = reviewFindings(review);
    if (review.state === "pull_request") {
      entries.push({
        at,
        from: null,
        to: null,
        text: `Agent review${of} left this for you; you approved it and Topiary opened its pull request`,
        detail: review.details || undefined,
        ...(findings.length ? { findings } : {}),
      });
      continue;
    }
    entries.push({
      at,
      from: null,
      to: null,
      text: sentBack
        ? `Agent reviewer requested changes${of}`
        : `Agent review${of} left this for you`,
      detail:
        review.details.replace(/^Sent back to the implementer: /, "") ||
        undefined,
      ...(findings.length ? { findings } : {}),
    });
  }
  // Stable sort: same-instant entries keep insertion order (created, recorded events, rebuilt runs, reviews).
  return entries.sort((a, b) => a.at.localeCompare(b.at));
}
