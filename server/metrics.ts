import { blockingBuckets, type BlockingStats } from "./blocking.js";
import { parseTime, type StatsInput } from "./stats.js";

/**
 * Prometheus metrics for the operator's own monitoring, served on GET /metrics when TOPIARY_METRICS=1.
 * Unlike the anonymous telemetry, these carry repository paths and model names, so they never leave the server unless
 * something scrapes it. Every counter is derived from SQLite on each scrape, so totals survive restarts and a run
 * counts once it has finished. The blocking-call and event-loop figures come from this process (server/blocking.ts).
 * docs/metrics.md lists every metric.
 */

/** One run, agent review or pull request draft going now. `startedAt` is in Unix milliseconds. */
export type ActiveWork = { kind: "run" | "agent_review" | "pr_draft"; repo: string; cardId: string; title: string; startedAt: number };
/** What is going now: the counts behind the `topiary_active_*` totals, and each piece of work for the Running now table. */
export type Live = { runs: number; reviews: number; pullRequests: number; work: ActiveWork[] };

/** Run duration buckets, in seconds: 1, 2, 5, 10, 15, 30 and 60 minutes, then 2 and 4 hours. */
const durationBuckets = [60, 120, 300, 600, 900, 1800, 3600, 7200, 14400];

type Labels = Record<string, string>;
type Sample = { labels: Labels; value: number; name?: string };
type HistogramRow = { labels: Labels; counts: number[]; count: number; sum: number };
type Family = { name: string; help: string; type: "counter" | "gauge" | "histogram"; samples: Sample[] };

const escape = (value: string) => value.replace(/\\/g, "\\\\").replace(/\n/g, "\\n").replace(/"/g, '\\"');
const labelText = (labels: Labels) => {
  const entries = Object.entries(labels);
  return entries.length ? `{${entries.map(([key, value]) => `${key}="${escape(value)}"`).join(",")}}` : "";
};
const number = (value: number) => Number.isFinite(value) ? String(value) : value > 0 ? "+Inf" : "NaN";

/** Sums values per label set, keeping the first-seen order. */
class Sums {
  private rows = new Map<string, Sample>();
  add(labels: Labels, value: number | null | undefined) {
    const key = JSON.stringify(labels);
    const row = this.rows.get(key) ?? this.rows.set(key, { labels, value: 0 }).get(key)!;
    row.value += value ?? 0;
  }
  get samples() { return [...this.rows.values()]; }
}

/** A histogram's bucket, sum and count samples, with `counts` already cumulative per bucket. */
const histogram = (name: string, buckets: number[], rows: Iterable<HistogramRow>): Sample[] => [...rows].flatMap(row => [
  ...buckets.map((bound, index) => ({ name: `${name}_bucket`, labels: { ...row.labels, le: String(bound) }, value: row.counts[index] })),
  { name: `${name}_bucket`, labels: { ...row.labels, le: "+Inf" }, value: row.count },
  { name: `${name}_sum`, labels: row.labels, value: row.sum },
  { name: `${name}_count`, labels: row.labels, value: row.count },
]);

export function renderMetrics(input: StatsInput, live: Live, version: string, blocking: BlockingStats): string {
  const runs = new Sums(), cost = new Sums(), tokens = new Sums(), cacheTasks = new Sums(), cacheHits = new Sums(), cacheSaved = new Sums();
  const durations = new Map<string, HistogramRow>();
  for (const run of input.runs) {
    if (run.status === "running") continue;
    const agent = run.agent || "unknown";
    runs.add({ repo: run.repo, agent, status: run.status, started_by: run.startedBy || "unknown" }, 1);
    cost.add({ repo: run.repo, agent }, run.cost);
    for (const [type, value] of [["input", run.inputTokens], ["output", run.outputTokens], ["cache_read", run.cacheReadTokens], ["cache_write", run.cacheWriteTokens]] as const) tokens.add({ repo: run.repo, agent, type }, value);
    cacheTasks.add({ repo: run.repo }, run.cacheTasks);
    cacheHits.add({ repo: run.repo }, run.cacheHits);
    cacheSaved.add({ repo: run.repo }, run.cacheSavedMs / 1000);
    const start = parseTime(run.startedAt), end = parseTime(run.finishedAt);
    if (start === null || end === null || end < start) continue;
    const seconds = (end - start) / 1000, labels = { repo: run.repo, agent, status: run.status }, key = JSON.stringify(labels);
    const row = durations.get(key) ?? durations.set(key, { labels, counts: durationBuckets.map(() => 0), count: 0, sum: 0 }).get(key)!;
    durationBuckets.forEach((bound, index) => { if (seconds <= bound) row.counts[index]++; });
    row.count++; row.sum += seconds;
  }
  const reviews = new Sums(), reviewCost = new Sums();
  for (const review of input.reviews) {
    if (review.state === "running") continue;
    reviews.add({ repo: review.repo, state: review.state }, 1);
    reviewCost.add({ repo: review.repo }, review.cost);
  }
  const cards = new Sums(), reviewRounds = new Sums(), ciReworks = new Sums();
  for (const card of input.cards) {
    cards.add({ repo: card.repo, status: card.status }, 1);
    reviewRounds.add({ repo: card.repo }, card.reviewRounds);
    ciReworks.add({ repo: card.repo }, card.ciReworks);
  }
  const families: Family[] = [
    { name: "topiary_info", help: "Topiary's version.", type: "gauge", samples: [{ labels: { version }, value: 1 }] },
    { name: "topiary_runs_total", help: "Finished agent runs, by outcome: review, failed or interrupted.", type: "counter", samples: runs.samples },
    { name: "topiary_run_duration_seconds", help: "Wall time of finished agent runs.", type: "histogram", samples: histogram("topiary_run_duration_seconds", durationBuckets, durations.values()) },
    { name: "topiary_run_cost_dollars_total", help: "Model spend of finished agent runs, in US dollars.", type: "counter", samples: cost.samples },
    { name: "topiary_run_tokens_total", help: "Tokens used by finished agent runs.", type: "counter", samples: tokens.samples },
    { name: "topiary_build_cache_tasks_total", help: "Turbo tasks in finished runs.", type: "counter", samples: cacheTasks.samples },
    { name: "topiary_build_cache_hits_total", help: "Turbo tasks served from cache in finished runs.", type: "counter", samples: cacheHits.samples },
    { name: "topiary_build_cache_saved_seconds_total", help: "Build time Turbo's cache saved in finished runs.", type: "counter", samples: cacheSaved.samples },
    { name: "topiary_agent_reviews_total", help: "Finished agent reviews, by outcome.", type: "counter", samples: reviews.samples },
    { name: "topiary_agent_review_cost_dollars_total", help: "Model spend of agent reviews, in US dollars.", type: "counter", samples: reviewCost.samples },
    { name: "topiary_card_review_rounds_total", help: "Times an operator requested changes on a card's run.", type: "counter", samples: reviewRounds.samples },
    { name: "topiary_card_ci_reworks_total", help: "Times a card went back to its agent to fix CI.", type: "counter", samples: ciReworks.samples },
    { name: "topiary_cards", help: "Cards per lane.", type: "gauge", samples: cards.samples },
    { name: "topiary_active_runs", help: "Agent runs going now.", type: "gauge", samples: [{ labels: {}, value: live.runs }] },
    { name: "topiary_active_agent_reviews", help: "Agent reviews going now.", type: "gauge", samples: [{ labels: {}, value: live.reviews }] },
    { name: "topiary_active_pull_request_drafts", help: "Automatic pull requests being drafted or pushed now.", type: "gauge", samples: [{ labels: {}, value: live.pullRequests }] },
    { name: "topiary_active_run_started_seconds", help: "Start time, in Unix seconds, of each run, agent review and pull request draft going now.", type: "gauge",
      // Cut by code point, so an emoji at the limit is kept whole rather than split into a lone surrogate.
      samples: live.work.map(item => ({ labels: { repo: item.repo, card: item.cardId, title: Array.from(item.title).slice(0, 80).join(""), kind: item.kind }, value: item.startedAt / 1000 })) },
    { name: "topiary_event_loop_delay_seconds", help: "Event-loop delay since the last scrape: quantile 0.5, 0.99, and 1 for the maximum.", type: "gauge", samples: [{ labels: { quantile: "0.5" }, value: blocking.eventLoop.p50 }, { labels: { quantile: "0.99" }, value: blocking.eventLoop.p99 }, { labels: { quantile: "1" }, value: blocking.eventLoop.max }] },
    { name: "topiary_blocking_call_duration_seconds", help: "Time the server was blocked by one synchronous child process (mostly Git), by call site.", type: "histogram", samples: histogram("topiary_blocking_call_duration_seconds", blockingBuckets, blocking.calls.map(row => ({ ...row, labels: { site: row.site } }))) },
    { name: "topiary_async_call_duration_seconds", help: "Wall time of one asynchronous child process (mostly Git), by call site. It does not block the server.", type: "histogram", samples: histogram("topiary_async_call_duration_seconds", blockingBuckets, blocking.asyncCalls.map(row => ({ ...row, labels: { site: row.site } }))) },
  ];
  return families.map(family => [`# HELP ${family.name} ${family.help}`, `# TYPE ${family.name} ${family.type}`, ...family.samples.map(sample => `${sample.name ?? family.name}${labelText(sample.labels)} ${number(sample.value)}`)].join("\n")).join("\n") + "\n";
}
