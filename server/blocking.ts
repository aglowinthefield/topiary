import * as childProcess from "node:child_process";
import { createHistogram } from "node:perf_hooks";

/**
 * Measures whether blocking child processes stall the server. Server modules import `execFileSync` from here
 * instead of node:child_process. It takes a call-site label first, `<file>.<function>.<step>` such as
 * `integration.snapshot.add`, unique to one call in the source, and records how long the call blocked under it.
 * Helpers like `git()` take the label from their caller. A call that blocks longer than `warnAfterMs` logs a warning.
 * The event-loop delay is sampled alongside. `execFile` is the asynchronous form for a call site moved off the event
 * loop: it is timed under its label too, in a histogram of its own. All start empty on every restart; /metrics shows
 * them (docs/metrics.md).
 */

/** Call duration buckets, in seconds. */
export const blockingBuckets = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 120];
const warnAfterMs = 250;
const sampleEveryMs = 10;

export type BlockingStats = {
  /** Event-loop delay since the last read, in seconds. Zero when nothing was sampled. */
  eventLoop: { p50: number; p99: number; max: number };
  calls: CallRow[];
  /** Calls made with `execFile`, which do not hold the event loop. */
  asyncCalls: CallRow[];
};
type CallRow = { site: string; counts: number[]; count: number; sum: number };

// A timer every 10 ms records how late it fired. monitorEventLoopDelay can't be used: its reset() also drops the
// time of the last tick, so a stall right after a scrape went unrecorded. Here a read clears the histogram only.
const eventLoop = createHistogram();
let lastTick = performance.now();
/** Records how late the tick due `sampleEveryMs` after the last one is, and starts the next interval from now. */
function sample(now: number) {
  eventLoop.record(Math.max(1, Math.round((now - lastTick - sampleEveryMs) * 1e6)));
  lastTick = now;
}
setInterval(() => sample(performance.now()), sampleEveryMs).unref();

const calls = new Map<string, CallRow>(), asyncCalls = new Map<string, CallRow>();

/** Records a call under `site` that started at `start`, and returns how many seconds it took. */
function record(rows: Map<string, CallRow>, site: string, start: number): number {
  const seconds = (performance.now() - start) / 1000;
  const row = rows.get(site) ?? rows.set(site, { site, counts: blockingBuckets.map(() => 0), count: 0, sum: 0 }).get(site)!;
  blockingBuckets.forEach((bound, index) => { if (seconds <= bound) row.counts[index]++; });
  row.count++; row.sum += seconds;
  return seconds;
}

function timed<Result>(site: string, run: () => Result): Result {
  const start = performance.now();
  try { return run(); }
  finally {
    const seconds = record(calls, site, start);
    if (seconds * 1000 > warnAfterMs) console.warn(`Blocking call at ${site} took ${Math.round(seconds * 1000)} ms`);
  }
}

export function execFileSync(site: string, file: string, args: readonly string[], options: childProcess.ExecFileSyncOptionsWithStringEncoding): string;
export function execFileSync(site: string, file: string, args?: readonly string[], options?: childProcess.ExecFileSyncOptions): string | Buffer;
export function execFileSync(site: string, file: string, args?: readonly string[], options?: childProcess.ExecFileSyncOptions) {
  return timed(site, () => childProcess.execFileSync(file, args, options));
}

/**
 * Runs `file` without holding the event loop and resolves with its stdout, or rejects as `execFileSync` would throw.
 * `input` is written to its stdin, which is closed either way. Its stderr is not kept.
 */
export function execFile(site: string, file: string, args: readonly string[], { input }: { input?: string } = {}): Promise<string> {
  const start = performance.now();
  return new Promise<string>((resolve, reject) => {
    const child = childProcess.execFile(file, args, { encoding: "utf8", maxBuffer: Number.POSITIVE_INFINITY }, (error, stdout) => error ? reject(error) : resolve(stdout));
    // A child that exits before reading its input breaks the pipe; the exit status is what reports it.
    child.stdin?.on("error", () => {}).end(input);
  }).finally(() => { record(asyncCalls, site, start); });
}

const copy = (rows: Map<string, CallRow>) => [...rows.values()].map(row => ({ ...row, counts: [...row.counts] }));

/** Call durations so far, and the event-loop delay since the last read, which this read starts afresh. */

export function blockingStats(): BlockingStats {
  // A stall that ends in the scrape itself has a tick overdue; count it in this window, not the next.
  const now = performance.now();
  if (now - lastTick > sampleEveryMs) sample(now);
  const sampled = eventLoop.count > 0, seconds = (ns: number) => sampled ? ns / 1e9 : 0;
  const stats = { eventLoop: { p50: seconds(eventLoop.percentile(50)), p99: seconds(eventLoop.percentile(99)), max: seconds(eventLoop.max) }, calls: copy(calls), asyncCalls: copy(asyncCalls) };
  eventLoop.reset();
  return stats;
}
