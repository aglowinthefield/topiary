import { useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  ArrowDownRight,
  ArrowUpRight,
  ChevronLeft,
  ChevronRight,
  Pause,
  Play,
} from "lucide-react";
import type { NurseryRun, NurseryTrail, RunningView } from "../shared/api.js";
import { api } from "./api.js";
import { Button } from "./components/ui/button";
import { Select } from "./components/ui/input";
import { Grow } from "./grow.js";
import { laneName } from "./model.js";
import { Flower, Ladybird, Plant } from "./nursery-plant.js";
import { PageHeader } from "./page-header.js";
import { repoName } from "./repo-appearance.js";
import { formatRoute } from "./route.js";
import { formatCost } from "./usage.js";
import "./styles/nursery.css";

type Calls = NonNullable<NurseryTrail>;
const perShelf = 12;
const clock = (value: string | number) =>
  new Date(value).toTimeString().slice(0, 5);
const day = (value: string) =>
  new Date(value).toLocaleDateString([], { month: "short", day: "numeric" });
const count = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
const errors = (run: NurseryRun) =>
  run.errors === null ? "Session unavailable" : count(run.errors, "tool error");
const cardLink = (run: { boardId: string; cardId: string }) =>
  formatRoute({ view: "board", boardId: run.boardId, cardId: run.cardId });

function Now({ live }: { live: RunningView }) {
  return (
    <>
      <span>{live.active.length} active</span>
      {live.queued.total > 0 && <span>{live.queued.total} queued</span>}
      <a
        href="/today"
        className="inline-flex items-center gap-1 underline underline-offset-4"
      >
        {live.waiting.length} for you <ArrowUpRight size={13} />
      </a>
    </>
  );
}

export function Nursery() {
  const top = useRef<HTMLDivElement>(null);
  const columns = useRef<HTMLDivElement>(null);
  const [snapshot, setSnapshot] = useState<{
    runs: NurseryRun[];
    live: RunningView;
    now: number;
  }>();
  const [stale, setStale] = useState(false);
  useLayoutEffect(() => {
    if (window.matchMedia("(max-width: 1023px)").matches)
      top.current?.scrollIntoView();
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    let timer: ReturnType<typeof setTimeout>;
    async function refresh() {
      try {
        const [runs, live] = await Promise.all([
          api<NurseryRun[]>("/nursery", { signal }),
          api<RunningView>("/running/view", { signal }),
        ]);
        if (!signal.aborted) {
          setSnapshot({ runs, live, now: Date.now() });
          setStale(false);
        }
      } catch {
        if (!signal.aborted) setStale(true);
      } finally {
        if (!signal.aborted) timer = setTimeout(refresh, 5000);
      }
    }
    void refresh();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, []);
  const [period, setPeriod] = useState("all");
  const [filter, setFilter] = useState("all");
  const [agent, setAgent] = useState<string | null>(null);
  const [selection, select] = useState<string>();
  const { runs = [], live, now = 0 } = snapshot ?? {};
  const agents = [...new Set(runs.map((run) => run.agent))].sort();
  const until = new Date(now);
  until.setHours(8, 0, 0, 0);
  const from = new Date(until);
  from.setDate(from.getDate() - 1);
  from.setHours(18);
  const inPeriod = runs.filter((run) => {
    const end = Date.parse(run.finishedAt!);
    return (
      period === "all" ||
      (period === "night"
        ? end >= +from && end < +until
        : end >= now - 86400000)
    );
  });
  const mentions = new Map<string, number>();
  for (const run of inPeriod)
    for (const phrase of run.mentions)
      mentions.set(phrase, (mentions.get(phrase) ?? 0) + 1);
  const repeated = [...mentions]
    .filter(([, n]) => n > 1)
    .sort((a, b) => b[1] - a[1]);
  const phrase = filter.startsWith("text:") ? filter.slice(5) : undefined;
  const matches = inPeriod.filter(
    (run) =>
      (agent === null || run.agent === agent) &&
      (filter === "all" ||
        (phrase
          ? run.mentions.includes(phrase)
          : filter === "errors"
            ? run.errors
            : run.attempt > 1)),
  );
  const index = Math.max(
    0,
    matches.findIndex((run) => run.id === selection),
  );
  const offset = Math.floor(index / perShelf) * perShelf;
  const shelf = matches.slice(offset, offset + perShelf);
  const selected = matches[index];
  const showMatches = (value: string) => {
    setFilter(value);
    select(undefined);
    top.current?.scrollIntoView();
  };
  const first = shelf[0],
    last = shelf.at(-1);
  const turn = (by: number) => select(matches[offset + by]?.id);
  return (
    <div ref={top} className="nursery min-h-dvh pb-10 text-sm">
      <PageHeader
        title="Nursery"
        above={
          <>
            <span>Agent activity</span>
            {live && !stale && <Now live={live} />}
          </>
        }
        actions={
          <>
            <Select
              aria-label="Finished when"
              value={period}
              className="w-auto"
              onChange={(event) => {
                setPeriod(event.target.value);
                if (phrase) setFilter("errors");
                select(undefined);
                setAgent(null);
              }}
            >
              <option value="all">Recent runs</option>
              <option value="day">Last 24 hours</option>
              <option value="night">Last night · 18–08</option>
            </Select>
            <Select
              aria-label="Run filter"
              value={filter}
              className="w-auto max-w-42"
              onChange={(event) => {
                setFilter(event.target.value);
                select(undefined);
              }}
            >
              <option value="all">All attempts</option>
              <option value="errors">Tool errors</option>
              <option value="again">Repeat attempts</option>
              {phrase && <option value={filter}>{phrase}</option>}
            </Select>
          </>
        }
      />
      <div className="px-6 lg:px-10">
        {stale ? (
          <p role="alert" className="mb-4 text-status-danger">
            Can’t refresh activity. Retrying…
          </p>
        ) : (
          !live && <p role="status">Reading run sessions…</p>
        )}
        {live && !stale && live.active.length > 0 && (
          <section
            aria-label="Active now"
            className="mb-5 border-t border-border"
          >
            {live.active.map((item) => (
              <a
                href={cardLink(item)}
                key={item.cardId + item.kind}
                className="flex items-center gap-2 border-b border-border py-2 hover:underline"
              >
                <Grow />
                <span className="small-print">{item.kind}</span>
                <span className="truncate">{item.title}</span>
                <code className="ml-auto max-w-1/3 truncate text-xs text-ink-muted">
                  {item.tool || "No tool recorded"}
                </code>
              </a>
            ))}
          </section>
        )}
        {snapshot && (
          <>
            {(agent !== null || phrase) && (
              <div className="mb-3 flex flex-wrap items-center gap-x-4 text-xs">
                {agent !== null && (
                  <span className="inline-flex items-center gap-2 break-all">
                    <Flower species={agents.indexOf(agent)} />
                    {agent || "Not recorded"}{" "}
                    <Button
                      size="sm"
                      variant="text"
                      onClick={() => {
                        setAgent(null);
                        select(undefined);
                      }}
                    >
                      All agents
                    </Button>
                  </span>
                )}
                {phrase && <span>Error output mentions “{phrase}”</span>}
              </div>
            )}
            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-3">
              <div className="small-print text-ink-muted">
                {first && last ? (
                  <>
                    {day(first.finishedAt!)}
                    {day(first.finishedAt!) !== day(last.finishedAt!) &&
                      ` – ${day(last.finishedAt!)}`}{" "}
                    · {offset + 1}–{offset + shelf.length} of {matches.length}{" "}
                    runs
                  </>
                ) : (
                  "No matching runs"
                )}
              </div>
              {matches.length > perShelf && (
                <div className="flex gap-2">
                  <Button
                    size="sm"
                    disabled={!offset}
                    onClick={() => turn(-perShelf)}
                  >
                    <ChevronLeft />
                    Newer
                  </Button>
                  <Button
                    size="sm"
                    disabled={offset + perShelf >= matches.length}
                    onClick={() => turn(perShelf)}
                  >
                    Older
                    <ChevronRight />
                  </Button>
                </div>
              )}
            </div>
            {selected && (
              <>
                <div
                  className="nursery-sill"
                  role="group"
                  aria-label="Most recently finished runs, newest first"
                >
                  {shelf.map((run, i) => {
                    const label = `${day(run.finishedAt!)} ${clock(run.finishedAt!)} · ${run.title} · Attempt ${run.attempt} · ${run.agent || "Agent unknown"} · ${run.calls ?? "—"} calls · ${errors(run)}${run.status === "review" ? "" : ` · Run ${run.status}`}`;
                    return (
                      <button
                        type="button"
                        key={run.id}
                        title={label}
                        aria-label={label}
                        aria-pressed={selected.id === run.id}
                        data-stopped={run.status !== "review" || undefined}
                        onClick={() => select(run.id)}
                        onKeyDown={(event) => {
                          const step =
                            event.key === "ArrowLeft"
                              ? -1
                              : event.key === "ArrowRight"
                                ? 1
                                : 0;
                          if (!step || !shelf[i + step]) return;
                          event.preventDefault();
                          const sibling =
                            step < 0
                              ? event.currentTarget.previousElementSibling
                              : event.currentTarget.nextElementSibling;
                          if (sibling instanceof HTMLElement) sibling.focus();
                          select(shelf[i + step].id);
                        }}
                      >
                        <Plant
                          species={agents.indexOf(run.agent)}
                          calls={run.calls}
                          errors={!!run.errors}
                          seed={run.id.charCodeAt(run.id.length - 1)}
                        />
                        <span>{clock(run.finishedAt!)}</span>
                      </button>
                    );
                  })}
                </div>
                <div className="nursery-legend flex flex-wrap items-center gap-x-5 gap-y-2 text-xs text-ink-muted">
                  <span>One pot per run. More calls grow taller plants.</span>
                  <span className="inline-flex items-center gap-1.5">
                    <Ladybird /> Tool error
                  </span>
                  {shelf.some((run) => run.status !== "review") && (
                    <span>Grey plants didn’t finish.</span>
                  )}
                  <a
                    href="#agents"
                    className="inline-flex items-center gap-1 underline underline-offset-3"
                  >
                    Compare agents <ArrowDownRight size={13} />
                  </a>
                </div>
                <div ref={columns} className="nursery-columns">
                  <section className="nursery-list min-w-0">
                    <h2 className="small-print flex justify-between border-b border-border pb-2 text-ink-muted">
                      <span>Finished</span>
                      <span>Calls</span>
                    </h2>
                    {shelf.map((run) => (
                      <button
                        type="button"
                        key={run.id}
                        aria-pressed={run.id === selected.id}
                        title={`${run.title} · ${errors(run)}`}
                        onClick={() => {
                          select(run.id);
                          if (top.current && top.current.clientWidth < 820)
                            columns.current?.scrollIntoView();
                        }}
                      >
                        <time>{clock(run.finishedAt!)}</time>
                        <Flower species={agents.indexOf(run.agent)} />
                        <span className="truncate">{run.title}</span>
                        {run.status !== "review" && (
                          <span className="shrink-0 text-xs text-status-danger">
                            Run {run.status}
                          </span>
                        )}
                        {!!run.errors && (
                          <span className="inline-flex items-center gap-1 font-mono text-xs text-status-danger">
                            <Ladybird />
                            {run.errors}
                            <span className="sr-only"> tool errors</span>
                          </span>
                        )}
                        <span className="ml-auto min-w-7 text-end font-mono text-xs">
                          {run.calls ?? "—"}
                          {run.partial && "+"}
                        </span>
                      </button>
                    ))}
                  </section>
                  <RunInspector
                    key={`${selected.id}:${filter}`}
                    run={selected}
                    filter={filter}
                    pin={() => select(selected.id)}
                    species={agents.indexOf(selected.agent)}
                  />
                </div>
              </>
            )}
            <section id="agents" className="mt-8 scroll-mt-6">
              {repeated.length > 0 && (
                <div className="mb-6">
                  <h2 className="small-print border-b border-border pb-2 text-ink-muted">
                    Repeated in tool errors · runs
                  </h2>
                  <div className="mt-2 flex flex-wrap gap-x-5 gap-y-1">
                    {repeated.map(([text, n]) => (
                      <Button
                        size="sm"
                        variant="text"
                        key={text}
                        onClick={() => {
                          setAgent(null);
                          showMatches(`text:${text}`);
                        }}
                      >
                        {text} · {n}
                      </Button>
                    ))}
                  </div>
                </div>
              )}
              <h2 className="small-print border-b border-border pb-2 text-ink-muted">
                Agents ·{" "}
                {period === "night"
                  ? "Yesterday 18:00 to today 08:00"
                  : period === "day"
                    ? "Last 24 hours"
                    : "Up to 200 finished runs"}
              </h2>
              <div className="nursery-models">
                {agents.map((name, i) => {
                  const group = inPeriod.filter((run) => run.agent === name);
                  if (!group.length) return null;
                  const calls = group.reduce(
                    (sum, run) => sum + (run.calls ?? 0),
                    0,
                  );
                  const failed = group.reduce(
                    (sum, run) => sum + (run.errors ?? 0),
                    0,
                  );
                  const costs = group.flatMap((run) =>
                    run.cost === null ? [] : [run.cost],
                  );
                  return (
                    <button
                      key={name}
                      aria-pressed={name === agent}
                      onClick={() => {
                        setAgent(name === agent ? null : name);
                        showMatches("all");
                      }}
                    >
                      <span className="inline-flex items-center gap-2 break-all font-mono text-xs">
                        <Flower species={i} />
                        {name || "Not recorded"}
                      </span>
                      <span>
                        {count(group.length, "run")} ·{" "}
                        {count(
                          group.filter((run) => run.attempt > 1).length,
                          "repeat",
                        )}
                      </span>
                      <span className="text-ink-muted">
                        {failed} errors / {calls} calls
                      </span>
                      <span className="text-ink-muted">
                        {costs.length === group.length
                          ? `${formatCost(costs.reduce((a, b) => a + b, 0) / costs.length)} per run`
                          : "Cost incomplete"}
                      </span>
                    </button>
                  );
                })}
              </div>
              {inPeriod.some((run) => run.partial || run.calls === null) && (
                <p className="mt-2 text-xs text-ink-muted">
                  Tool counts only include available calls. Some sessions are
                  missing or partial.
                </p>
              )}
            </section>
          </>
        )}
      </div>
    </div>
  );
}

function RunInspector({
  run,
  species,
  filter,
  pin,
}: {
  pin: () => void;
  run: NurseryRun;
  species: number;
  filter: string;
}) {
  const [calls, setCalls] = useState<NurseryTrail>();
  useEffect(() => {
    const controller = new AbortController();
    void api<NurseryTrail>(`/nursery/${encodeURIComponent(run.id)}`, {
      signal: controller.signal,
    }).then(setCalls, () => {
      if (!controller.signal.aborted) setCalls(null);
    });
    return () => controller.abort();
  }, [run.id]);
  return (
    <section
      className="nursery-run min-w-0"
      aria-label="Selected attempt"
      onFocus={pin}
    >
      <div className="small-print flex flex-wrap justify-between gap-2 border-b border-border pb-2 text-ink-muted">
        <span className="truncate">
          {repoName(run.repo)} · Attempt {run.attempt}
        </span>
        <span>
          {day(run.finishedAt!)} · {clock(run.finishedAt!)}
        </span>
      </div>
      <h2 className="mt-3 text-base font-semibold">
        <a href={cardLink(run)} className="break-words hover:underline">
          {run.title} <ArrowUpRight className="inline" size={16} />
        </a>
      </h2>
      <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-ink-muted">
        <span className="inline-flex items-center gap-1.5 break-all font-mono">
          <Flower species={species} />
          {run.agent || "Agent unknown"}
        </span>
        <span>
          {run.turnsIncomplete ? "≥" : ""}
          {count(run.turns, "turn")}
        </span>
        <span>{formatCost(run.cost)}</span>
        <span>Card now: {laneName(run.cardStatus)}</span>
        {run.status !== "review" && (
          <span className="text-status-danger">Run {run.status}</span>
        )}
      </div>
      {run.partial && (
        <p className="mt-3 text-xs text-ink-muted">
          Partial session · up to 512 calls shown.
        </p>
      )}
      {calls?.length ? (
        <Replay
          calls={calls}
          initial={calls.findIndex((call) =>
            filter === "errors"
              ? call.result === "error"
              : filter.startsWith("text:") &&
                call.mentions.includes(filter.slice(5)),
          )}
        />
      ) : (
        <p className="mt-5 text-ink-muted">
          {calls === undefined
            ? "Reading tools…"
            : calls === null
              ? "Session unavailable."
              : "No tool calls recorded."}
        </p>
      )}
    </section>
  );
}

function Replay({ calls, initial }: { calls: Calls; initial: number }) {
  const [position, seek] = useState(Math.max(0, initial));
  const [playing, play] = useState(false);
  const [speed, setSpeed] = useState(1);
  const last = calls.length - 1;
  const toggle = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const key = (event: KeyboardEvent) => {
      if (
        event.key !== "r" ||
        event.repeat ||
        event.defaultPrevented ||
        event.ctrlKey ||
        event.metaKey ||
        event.altKey
      )
        return;
      if (
        (event.target as HTMLElement)?.closest(
          "[role=dialog],input,select,textarea,[contenteditable]",
        )
      )
        return;
      event.preventDefault();
      toggle.current?.focus();
      toggle.current?.click();
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, []);
  const problems = calls.flatMap((call, i) =>
    call.result === "error" ? [i] : [],
  );
  const current = calls[position];
  const start = Math.max(0, Math.min(position - 2, calls.length - 6));
  const move = (i: number) => {
    seek(i);
    play(false);
  };
  useEffect(() => {
    if (!playing) return;
    const timer = setTimeout(() => {
      seek(position + 1);
      if (position + 1 >= last) play(false);
    }, 1000 / speed);
    return () => clearTimeout(timer);
  }, [playing, position, last, speed]);
  return (
    <div className="mt-4">
      <div className="flex flex-wrap items-center gap-2">
        <Button
          variant="main"
          ref={toggle}
          title="Play or pause replay (R)"
          aria-keyshortcuts="r"
          className="min-w-24"
          disabled={!last}
          onClick={() => {
            if (position === last) seek(0);
            play(!playing);
          }}
        >
          {playing ? (
            <>
              <Pause />
              Pause
            </>
          ) : (
            <>
              <Play />
              {position > 0 && position < last ? "Resume" : "Replay"}
            </>
          )}
        </Button>
        <Select
          className="w-auto"
          aria-label="Replay speed in calls per second"
          value={speed}
          onChange={(event) => setSpeed(Number(event.target.value))}
        >
          {[1, 2, 4].map((n) => (
            <option key={n} value={n}>
              {n} call{n === 1 ? "" : "s"}/s
            </option>
          ))}
        </Select>
        {problems.length === 1 && problems[0] === position ? (
          <span className="inline-flex items-center gap-1.5 text-xs text-ink-muted">
            <Ladybird />
            Only error
          </span>
        ) : (
          problems.length > 0 && (
            <Button
              variant="text"
              onClick={() =>
                move(problems.find((i) => i > position) ?? problems[0])
              }
            >
              Next error ({problems.length})
            </Button>
          )
        )}
      </div>
      <div className="nursery-tape" data-dense={calls.length > 140}>
        {calls.map((call, i) => (
          <span
            aria-hidden="true"
            key={i}
            data-result={call.result}
            data-current={i === position}
          />
        ))}
        <input
          type="range"
          style={{ "--step": `${100 / calls.length}%` } as React.CSSProperties}
          aria-label="Tool call"
          aria-valuetext={`Call ${position + 1} of ${calls.length}: ${current.tool} · ${current.result}`}
          min={0}
          max={last}
          value={position}
          onChange={(event) => move(Number(event.target.value))}
        />
      </div>
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-xs text-ink-muted">
        <span className="font-mono">
          Call {position + 1} / {calls.length}
        </span>
        <span>
          {new Date(current.at).toTimeString().slice(0, 8)} ·{" "}
          {current.durationMs !== null &&
            (current.durationMs < 1000
              ? `${current.durationMs} ms · `
              : `${(current.durationMs / 1000).toFixed(1)} s · `)}
          {current.result === "error"
            ? "Tool error"
            : current.result === "ok"
              ? "Returned OK"
              : "Result unknown"}
        </span>
      </div>
      {current.mentions.length > 0 && (
        <p className="mt-2 text-xs text-status-danger">
          Error output mentions{" "}
          {current.mentions.map((text) => `“${text}”`).join(", ")}
        </p>
      )}
      <div className="mt-2 border-t border-border">
        {calls.slice(start, start + 6).map((call, i) => (
          <button
            type="button"
            key={start + i}
            onClick={() => move(start + i)}
            aria-pressed={position === start + i}
            className="nursery-call"
            title={call.preview}
          >
            <span className="text-ink-muted">{start + i + 1}</span>
            <span className="truncate font-medium">{call.tool}</span>
            <code className="min-w-0">{call.preview || "—"}</code>
            {call.result === "error" && (
              <span className="text-status-danger">Error</span>
            )}
          </button>
        ))}
      </div>
    </div>
  );
}
