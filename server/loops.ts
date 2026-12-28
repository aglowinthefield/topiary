import type { ChildProcess } from "node:child_process";
import { z } from "zod";
import type { LoopRow, LoopsView } from "../shared/api.js";
import { killTree, spawnTree } from "./platform.js";
import { redactSessionText } from "./secrets.js";

// Recurring agent loops run outside Topiary, on the machine's own timers. The command in TOPIARY_LOOPS_COMMAND prints
// facts about them, and the rules here say what the facts mean, for Today and the Herdr sidebar alike.

const time = z.iso.datetime({ offset: true }).nullable();
/** What the command prints: one entry per loop, or two that share a name when a loop has two halves. */
const facts = z.object({
  loops: z.array(
    z.object({
      name: z.string(),
      /** What to call this half; "" for a loop without halves. */
      half: z.string(),
      enabled: z.boolean(),
      /** The loop's own off rule stopped it. */
      off: z.boolean(),
      /** When its timer last fired and fires next. */
      last: time,
      next: time,
      /** When the run in progress started. */
      running: time,
      queued: z.boolean(),
      /** When its last run failed. */
      failed: time,
      /** Since when something it needs is out. */
      down: time,
      finished: time,
      /** When the loop was installed, and when it was last switched on: it owes no run from before either. */
      written: time,
      started: time,
      /** Answers it waits for from you. */
      open: z.number().int().nonnegative(),
      /** Why its state can't be read. */
      error: z.string().nullable(),
    }),
  ),
});
type Loop = z.infer<typeof facts>["loops"][number];
/** The last reading: when it ended, and its loops or why there are none. */
export type LoopsReading = { at: number } & ({ loops: Loop[] } | { error: string });

const minute = 60_000;
/** Loops run nightly or weekly, so their facts can be a minute old. */
const readEvery = minute;
/** Facts older than this say nothing about now. */
const stale = 3 * minute;
/** A timer that just fired gets this long to start its run before the run counts as missed. */
const grace = 5 * minute;
/** Enabling a timer can stamp it as fired in the same moment, so a run due within this of its start isn't owed. */
const startGrace = minute;

/** Far more than any list of loops, in characters. */
const maxOutput = 1_000_000;
/** The command ran and gave no usable answer; the message follows its name. */
class CommandError extends Error {}

// A row speaks for its worst half. A half that is off or new stays behind a healthy one, in the detail.
const worstFirst: LoopRow["kind"][] = ["unknown", "failed", "down", "missed", "running", "queued", "ok", "never", "off"];
const wrong = new Set<LoopRow["kind"]>(["unknown", "failed", "down", "missed"]);

const at = (iso: string | null) => Date.parse(iso ?? "");
function span(ms: number): string {
  const minutes = Math.floor(ms / minute);
  if (minutes < 1) return "<1m";
  if (minutes < 60) return `${minutes}m`;
  return minutes < 1440 ? `${Math.floor(minutes / 60)}h` : `${Math.floor(minutes / 1440)}d`;
}
const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/** One half's state and how to say it. */
function state(loop: Loop, now: number): [LoopRow["kind"], string] {
  const since = (iso: string) => span(now - at(iso));
  if (loop.error) return ["unknown", `can't check, ${loop.error}`];
  // A run started by hand counts, even with the timer off.
  if (loop.running) return ["running", `running for ${since(loop.running)}`];
  if (loop.off) return ["off", "stopped by its off rule"];
  if (loop.queued) return ["queued", "waiting its turn"];
  if (!loop.enabled) return ["off", "switched off"];
  if (loop.failed && !(at(loop.finished) > at(loop.failed))) return ["failed", `failed ${since(loop.failed)} ago`];
  if (loop.down) return ["down", `can't run, down for ${since(loop.down)}`];
  // Runs are owed from the last finish, or for a loop with none from when it was written, and only once it was started.
  const owedFrom = Math.max(at(loop.finished ?? loop.written) || 0, (at(loop.started) || 0) + startGrace);
  const due = [loop.next, loop.last].find(iso => at(iso) < now - grace && at(iso) > owedFrom);
  if (due) return ["missed", `missed its run ${since(due)} ago`];
  if (!loop.finished) return ["never", "hasn't run yet"];
  return ["ok", `finished ${since(loop.finished)} ago`];
}

function row(name: string, loops: Loop[], now: number): LoopRow {
  const halves = loops.map(loop => {
    const [kind, text] = state(loop, now);
    return {
      kind, text, half: loop.half,
      finished: loop.finished && kind !== "ok" ? `last finished ${span(now - at(loop.finished))} ago` : "",
      since: at(loop.running ?? loop.finished) || 0,
      next: kind !== "off" && at(loop.next) > now ? `next in ${span(at(loop.next) - now)}` : "",
    };
  });
  // Between equals, the later half speaks: the last to finish, or the one that just took over the run.
  const worst = halves.reduce((a, b) => (worstFirst.indexOf(b.kind) - worstFirst.indexOf(a.kind) || a.since - b.since) < 0 ? b : a);
  // A broken half keeps the row; the other one comes second when it is broken too or running.
  const others = halves.filter(half => half !== worst && (wrong.has(half.kind) || (half.kind === "running" && worst.kind !== "running")));
  // The half is named when it is running, when the other one is in a different state, or when both are named.
  const named = worst.half && (worst.kind === "running" || others.length > 0 || halves.some(half => half.kind !== worst.kind));
  const open = loops.reduce((sum, loop) => sum + loop.open, 0);
  const waiting = open ? `${open} waiting for you` : "";
  return {
    name,
    kind: worst.kind,
    tone: wrong.has(worst.kind) ? "wrong" : open ? "you" : "quiet",
    state: capital(named ? `${worst.half}: ${worst.text}` : worst.text),
    also: [...others.map(half => `${half.half} ${half.text}`.trim()), waiting].filter(Boolean).join(" · ") || worst.next,
    detail: [
      ...halves.map(half => [capital(half.half ? `${half.half}: ${half.text}` : half.text), half.finished, half.next].filter(Boolean).join(" · ")),
      ...(waiting ? [waiting] : []),
    ],
  };
}

/** Rows appear only while the reading is fresh and worked, so old facts never pass for healthy ones; otherwise `note` says why. */
export function loopsView(reading: LoopsReading | null, now: number): LoopsView {
  if (!reading || now - reading.at > stale) return { rows: [], note: "Checking…" };
  if ("error" in reading) return { rows: [], note: reading.error };
  const names = [...new Set(reading.loops.map(loop => loop.name))];
  return {
    rows: names.map(name => row(name, reading.loops.filter(loop => loop.name === name), now)),
    note: names.length ? "" : "No loops.",
  };
}

/** Reads the loops when someone looks, at most once a minute, and never makes a request wait for it. */
export class Loops {
  private reading: LoopsReading | null = null;
  private pending: Promise<void> | null = null;
  private child: ChildProcess | null = null;
  private stopped = false;
  private argv: string[];

  /** `line` is a command and its arguments, split on spaces and run without a shell. Empty turns loops off. */
  constructor(line = "", private timeoutMs = 20_000) {
    this.argv = line.split(/\s+/).filter(Boolean);
  }

  view(now = Date.now()): LoopsView | undefined {
    if (!this.argv.length) return undefined;
    if (!this.pending && !this.stopped && (!this.reading || now - this.reading.at >= readEvery))
      this.pending = this.read().then(reading => { this.reading = reading; this.pending = null; this.child = null; });
    return loopsView(this.reading, now);
  }

  /** Resolves once a reading in progress has ended. */
  async settled(): Promise<void> { await this.pending; }

  /** Ends a reading in progress and starts no more. */
  shutdown(): void {
    this.stopped = true;
    if (this.child) killTree(this.child, "SIGKILL");
  }

  /** Never rejects: what goes wrong becomes the reading's error. */
  private async read(): Promise<LoopsReading> {
    const bin = this.argv[0];
    try {
      const { loops } = facts.parse(JSON.parse(await this.run()));
      return { at: Date.now(), loops: loops.map(loop => ({ ...loop, error: loop.error && redactSessionText(loop.error) })) };
    } catch (error) {
      const why = error instanceof CommandError ? error.message
        : error instanceof SyntaxError || error instanceof z.ZodError ? "printed something other than loop facts"
        : (error as NodeJS.ErrnoException).code === "ENOENT" ? "not found" : "couldn't start";
      // A setting written as TOKEN=... command makes the credential the command's name.
      const said = redactSessionText(`${bin} ${why}`);
      if (!this.stopped) console.warn(`[loops] ${said}`);
      return { at: Date.now(), error: `Can't check: ${said}` };
    }
  }

  /**
   * The command's output. Its stderr is dropped, since it can hold credentials, but the reading lasts while
   * something it started holds either pipe, so the deadline can end that too.
   */
  private run(): Promise<string> {
    return new Promise((resolve, reject) => {
      const [bin, ...args] = this.argv;
      const child = this.child = spawnTree(bin, args, { stdio: ["ignore", "pipe", "pipe"] });
      child.stderr?.resume();
      let stdout = "";
      const fail = (why: string) => {
        clearTimeout(timer);
        try { killTree(child, "SIGKILL"); } catch { /* Already gone. */ }
        // A process that left the group would hold the pipes open; answer without waiting for `close`.
        child.stdout?.destroy(); child.stderr?.destroy();
        reject(new CommandError(why));
      };
      const timer = setTimeout(() => fail(`took over ${this.timeoutMs / 1000} seconds`), this.timeoutMs);
      child.stdout?.setEncoding("utf8").on("data", (chunk: string) => {
        if (stdout.length + chunk.length > maxOutput) fail("printed too much");
        else stdout += chunk;
      });
      child.once("error", error => { clearTimeout(timer); reject(error); });
      child.once("close", code => {
        clearTimeout(timer);
        if (code === 0) resolve(stdout);
        else reject(new CommandError(`exited ${code ?? "early"}`));
      });
    });
  }
}
