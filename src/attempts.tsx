import { useEffect, useRef, useState } from "react";
import { ChevronDown, ChevronRight, Clock3, Sprout } from "lucide-react";
import { date } from "./api.js";
import { Badge } from "./components/ui/badge.js";
import { Button } from "./components/ui/button.js";
import {
  atSendBackLimit,
  sendBackText,
  type AutoReviewJob,
  type Card,
  type Run,
} from "./model.js";
import { costByKind, runKindLabels } from "./run-kinds.js";
import { ErrorMessage } from "./error-message.js";
import { nurseryPath, visit } from "./route.js";
import { formatCost, usageTitle, type UsageFields } from "./usage.js";

// Cost of one attempt or review. Older attempts without a usage record show "—", never $0.
export function CostBadge({
  usage,
  label = "Cost",
}: {
  usage: UsageFields;
  label?: string;
}) {
  return (
    <span
      title={usageTitle(usage)}
      className="rounded bg-muted px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground"
    >
      {label}: {formatCost(usage.cost)}
    </span>
  );
}

const plural = (count: number, word: string) =>
  `${count} ${word}${count === 1 ? "" : "s"}`;

// Plain-language rework count, e.g. "3 attempts · 2 review rounds (Request changes)".
export function reworkSummary(
  card: Pick<Card, "attempts" | "reviewRounds">,
): string {
  return `${plural(card.attempts, "attempt")} · ${plural(card.reviewRounds, "review round")} (Request changes)`;
}

/**
 * How many times the agent reviewer sent the card back, out of the limit before it hands the card to you. With the
 * card's review jobs (card details) the hover lists the reviewer's reasons, oldest first.
 */
export function SendBackBadge({
  card,
  jobs,
  short = false,
}: {
  card: Pick<Card, "status" | "reviewerSendBacks" | "reviewerSendBackLimit">;
  jobs?: AutoReviewJob[];
  /** The count alone in plain small print, for a board tile; what happens next stays in the hover. */
  short?: boolean;
}) {
  const text = sendBackText(card);
  if (!text) return null;
  const atLimit = atSendBackLimit(card);
  const finished = card.status === "done" || card.status === "archived";
  const reasons = (jobs ?? [])
    .filter((job) => job.changes)
    .sort((a, b) => a.startedAt.localeCompare(b.startedAt))
    .map(
      (job, index) =>
        `${index + 1}. ${job.details.replace(/^Sent back to the implementer: /, "")}`,
    );
  const limit = finished
    ? ""
    : atLimit
      ? " The agent still reviews the next attempt and can approve it, but if it asks for changes again, the card comes to you."
      : ` After ${card.reviewerSendBackLimit} send-backs, the reviewer's next request for changes comes to you.`;
  const props = {
    "data-testid": "send-back-count",
    title: `The agent reviewer sent this card back to its implementer.${limit}\n${reasons.length ? reasons.join("\n") : "Open the card for the reviewer's reasons."}`,
    className: "tabular-nums",
  };
  if (short)
    return (
      <span {...props}>
        Sent back {card.reviewerSendBacks}/{card.reviewerSendBackLimit}
      </span>
    );
  return (
    <Badge tone={atLimit ? "success" : "warning"} {...props}>
      {text}
    </Badge>
  );
}

// Shows which provider/model ran a phase, e.g. "Run: anthropic/claude-sonnet-4-5".
export function AgentBadge({
  phase,
  agent,
  pending = false,
}: {
  phase: string;
  agent: string;
  pending?: boolean;
}) {
  const text = agent || (pending ? "starting…" : "not recorded");
  return (
    <span
      title={`${phase} agent: ${agent || (pending ? "not reported yet" : "not recorded for this older run")}`}
      className="min-w-0 max-w-full truncate rounded bg-muted px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground"
    >
      {phase}: {text}
    </span>
  );
}

const OUTPUT_TAIL_LINES = 40;

function errorPrompt(
  run: Run,
  card?: Pick<Card, "title" | "repo"> | null,
): string {
  const lines = [
    "A Topiary agent run failed. Investigate the failure and fix the cause.",
    "",
  ];
  if (card?.title) lines.push(`Card: ${card.title}`);
  if (card?.repo) lines.push(`Repo: ${card.repo}`);
  lines.push(`Attempt: #${run.attempt} (${run.status})`);
  if (run.worktree) lines.push(`Worktree: ${run.worktree}`);
  lines.push(`Started: ${run.startedAt}`);
  if (run.finishedAt) lines.push(`Finished: ${run.finishedAt}`);
  lines.push("", "Error:", "```", run.error ?? "", "```");
  const output = run.output.trim();
  if (output) {
    const tail = output.split("\n").slice(-OUTPUT_TAIL_LINES).join("\n");
    lines.push(
      "",
      `Last agent output (up to ${OUTPUT_TAIL_LINES} lines):`,
      "```",
      tail,
      "```",
    );
  }
  return lines.join("\n");
}

// The card's spend split by why each run happened, plus its agent reviews, so the parts add up to the card total.
function CostSplit({ runs, reviews }: { runs: Run[]; reviews: UsageFields[] }) {
  const split = costByKind(runs, reviews);
  const parts = [
    ...split.kinds.map((part) => ({
      key: part.kind,
      label: runKindLabels[part.kind],
      count: part.runs,
      cost: part.cost,
    })),
    ...(reviews.length
      ? [
          {
            key: "reviews",
            label: "Agent review",
            count: reviews.length,
            cost: split.reviews,
          },
        ]
      : []),
  ];
  return (
    <ul
      data-testid="cost-split"
      aria-label="Cost by kind"
      className="-mt-2 mb-4 flex flex-wrap gap-x-4 gap-y-1 font-mono text-[11px] text-muted-foreground"
    >
      {parts.map((part) => (
        <li key={part.key} data-kind={part.key}>
          {part.label}
          {part.count > 1 ? ` ×${part.count}` : ""}:{" "}
          <span className="text-foreground">{formatCost(part.cost)}</span>
        </li>
      ))}
    </ul>
  );
}

function TimelapseLink({ run }: { run: string }) {
  return (
    <Button asChild variant="secondary" size="sm">
      <a href={nurseryPath(run, true)} onClick={visit}>
        <Sprout /> Watch the time-lapse
      </a>
    </Button>
  );
}

export function AttemptList({
  runs,
  card,
  reviews = [],
}: {
  runs: Run[];
  /** The card's agent reviews; their cost is part of the card total. */
  reviews?: UsageFields[];
  card?:
    | (Pick<Card, "title" | "repo" | "reviewRounds"> &
        Partial<Pick<Card, "cost" | "usageIncomplete">>)
    | null;
}) {
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [copyFeedback, setCopyFeedback] = useState<{
    runId: string;
    copied: boolean;
    kind: "path" | "error";
  } | null>(null);
  const feedbackTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (feedbackTimer.current) clearTimeout(feedbackTimer.current);
    },
    [],
  );
  const copy = async (runId: string, text: string, kind: "path" | "error") => {
    try {
      await navigator.clipboard.writeText(text);
      setCopyFeedback({ runId, copied: true, kind });
    } catch {
      setCopyFeedback({ runId, copied: false, kind });
    }
    if (feedbackTimer.current) clearTimeout(feedbackTimer.current);
    feedbackTimer.current = setTimeout(() => setCopyFeedback(null), 3000);
  };
  return (
    <div className="mt-8">
      <div className="mb-4 flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="text-sm font-semibold text-muted-foreground">
          Attempts
        </h3>
        {runs.length > 0 && (
          <span
            className="font-mono text-[11px] text-muted-foreground"
            title="Sum of every attempt and agent review on this card"
          >
            Card total: {formatCost(card?.cost)}
            {card?.usageIncomplete && typeof card.cost === "number"
              ? " + older attempts not recorded"
              : ""}
          </span>
        )}
      </div>
      <p
        data-testid="rework-summary"
        className="-mt-2 mb-4 text-xs text-muted-foreground"
      >
        {reworkSummary({
          attempts: runs.length,
          reviewRounds: card?.reviewRounds ?? 0,
        })}
      </p>
      {runs.length > 0 && <CostSplit runs={runs} reviews={reviews} />}
      <div className="space-y-4">
        {runs.map((run, index) => {
          const open = expanded[run.id] ?? index === 0;
          return (
            <div
              key={run.id}
              className="overflow-hidden rounded-lg border border-border bg-background"
            >
              <button
                type="button"
                aria-expanded={open}
                aria-controls={`attempt-${run.id}`}
                onClick={() =>
                  setExpanded((previous) => ({
                    ...previous,
                    [run.id]: !(previous[run.id] ?? index === 0),
                  }))
                }
                className="flex w-full flex-wrap items-center gap-3 px-4 py-3 text-left text-xs hover:bg-accent/45 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                {open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                <span className="font-mono text-primary">
                  Attempt #{run.attempt}
                </span>
                <span className="capitalize">{run.status}</span>
                {run.kind && run.kind !== "first" && (
                  <span
                    data-testid="run-kind"
                    className="text-muted-foreground"
                  >
                    {runKindLabels[run.kind]}
                  </span>
                )}
                {run.startedBy === "auto" && (
                  <span className="rounded bg-primary/10 px-1 text-primary">
                    Auto pickup
                  </span>
                )}
                <AgentBadge
                  phase="Run"
                  agent={run.agent}
                  pending={run.status === "running"}
                />
                <CostBadge usage={run} />
                <span className="ml-auto flex items-center gap-1 text-muted-foreground">
                  <Clock3 size={12} /> {date(run.startedAt)}
                </span>
              </button>
              {open && (
                <div
                  id={`attempt-${run.id}`}
                  className="border-t border-border"
                >
                  {run.sessionFile && (
                    <div className="px-4 pt-3">
                      <TimelapseLink run={run.id} />
                    </div>
                  )}
                  {(run.worktree || run.error) && (
                    <div className="px-4 pt-3 text-[11px]">
                      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                        <span className="min-w-0 flex-1 font-mono text-muted-foreground [overflow-wrap:anywhere]">
                          {run.worktree ?? "No worktree"}
                        </span>
                        <Button
                          type="button"
                          variant="secondary"
                          size="sm"
                          className="shrink-0"
                          onClick={() => {
                            if (run.error)
                              void copy(
                                run.id,
                                errorPrompt(run, card),
                                "error",
                              );
                            else if (run.worktree)
                              void copy(run.id, run.worktree, "path");
                          }}
                        >
                          {run.error ? "Copy error" : "Copy path"}
                        </Button>
                      </div>
                      {copyFeedback?.runId === run.id && (
                        <p
                          role={copyFeedback.copied ? "status" : "alert"}
                          className={`mt-1 ${copyFeedback.copied ? "text-primary" : "text-destructive"}`}
                        >
                          {copyFeedback.kind === "error"
                            ? copyFeedback.copied
                              ? "Error copied as agent prompt"
                              : "Could not copy error"
                            : copyFeedback.copied
                              ? "Path copied"
                              : "Could not copy path"}
                        </p>
                      )}
                    </div>
                  )}
                  {run.error && (
                    <div className="px-4 pt-3 text-xs text-destructive">
                      <ErrorMessage error={run.error} />
                    </div>
                  )}
                  <pre className="max-h-72 overflow-auto whitespace-pre-wrap break-words p-4 font-mono text-[11px] leading-5 text-foreground/75">
                    {run.output ||
                      (run.status === "running"
                        ? "Waiting for Pi output…"
                        : "No assistant output recorded.")}
                  </pre>
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
