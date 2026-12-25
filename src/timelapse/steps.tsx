import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";
import type {
  RunStory,
  StoryCall,
  StoryStep,
  StoryStepDetail,
} from "../../shared/run-story.js";
import { api } from "../api.js";
import { Input } from "../components/ui/input";
import type { Player } from "./player.js";
import { usePlayerStep } from "./player.js";
import {
  activities,
  activityOf,
  clock,
  fileName,
  plainWords,
  span,
  startOf,
} from "./reading.js";

const filters = [
  { id: "all", label: "All" },
  { id: "change", label: "Changes" },
  { id: "check", label: "Checks" },
  { id: "failed", label: "Failures" },
] as const;
type Filter = (typeof filters)[number]["id"];

const keeps: Record<Filter, (step: StoryStep) => boolean> = {
  all: () => true,
  change: (step) => step.calls.some((call) => call.changes.length > 0),
  check: (step) => step.calls.some((call) => call.kind === "check"),
  failed: (step) =>
    !!step.error ||
    step.calls.some((call) => call.failed || call.passed === false),
};
const shownCalls = 3;

/** Every step in order, with search and filters. A step opens to its full words, commands and output. */
export function Steps({
  story,
  player,
  picked,
  onUnpick,
}: {
  story: RunStory;
  player: Player;
  picked: number | null;
  onUnpick(): void;
}) {
  const [filter, setFilter] = useState<Filter>("all");
  const [search, setSearch] = useState("");
  const current = usePlayerStep(player);
  const list = useRef<HTMLOListElement>(null);
  const atEnd = useRef(true);
  const previousStory = useRef(story);
  const needle = search.trim().toLowerCase();
  const steps = useMemo(
    () =>
      story.steps
        .map((step, position) => ({ step, position }))
        .filter(
          ({ step }) =>
            step.type !== "extra" &&
            keeps[filter](step) &&
            (picked === null ||
              step.calls.some(
                (call) =>
                  call.looks.includes(picked) || call.changes.includes(picked),
              )) &&
            (!needle ||
              [
                step.said,
                step.thought,
                ...step.calls.map((call) => call.label),
                ...step.calls.flatMap((call) =>
                  [...call.looks, ...call.changes].map(
                    (file) => story.files[file].path,
                  ),
                ),
              ].some((text) => text.toLowerCase().includes(needle))),
        ),
    [story, filter, picked, needle],
  );
  useLayoutEffect(() => {
    // Only the list scrolls, never the page, so the garden stays in view while it plays.
    const box = list.current;
    const refreshed =
      previousStory.current !== story &&
      previousStory.current.run.status === "running";
    previousStory.current = story;
    if (!box || box.contains(document.activeElement)) return;
    // Use the scroll position *before* the poll appended rows, including the final poll.
    if (
      refreshed ||
      (story.run.status === "running" && player.t === player.playback.length)
    ) {
      if (atEnd.current) box.scrollTop = box.scrollHeight;
      return;
    }
    const row = box.querySelector<HTMLElement>(`[data-step="${current}"]`);
    if (!row) return;
    const top = row.offsetTop - box.offsetTop;
    if (top < box.scrollTop + 20 || top + 60 > box.scrollTop + box.clientHeight)
      box.scrollTop = Math.max(0, top - box.clientHeight / 3);
  }, [current, story, player]);
  return (
    <section
      aria-labelledby="lapse-steps"
      className="min-w-0 [overflow-wrap:anywhere]"
    >
      <div className="small-print mb-2 flex items-center gap-3">
        <h2 id="lapse-steps">Step by step</h2>
        <i aria-hidden="true" className="flex-1 border-t border-ink" />
        <span className="tabular-nums text-ink-muted">{steps.length}</span>
      </div>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2 pb-2">
        <Input
          type="search"
          value={search}
          onChange={(event) => setSearch(event.target.value)}
          placeholder="Search words, commands and files"
          aria-label="Search the steps"
          className="h-7 min-w-0 flex-1 basis-52 text-[13px]"
        />
        <div role="group" aria-label="Show" className="flex gap-3">
          {filters.map((item) => (
            <button
              key={item.id}
              type="button"
              aria-pressed={filter === item.id}
              onClick={() => setFilter(item.id)}
              className={`cursor-pointer py-1 text-[13px] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-pen ${filter === item.id ? "text-ink underline decoration-pen decoration-2 underline-offset-4" : "text-ink-muted hover:text-ink"}`}
            >
              {item.label}
            </button>
          ))}
        </div>
      </div>
      {picked !== null && (
        <p className="pb-2 text-[13px] text-ink-muted">
          Only steps that named{" "}
          <span className="font-mono text-xs text-ink">
            {fileName(story.files[picked].path)}
          </span>
          .{" "}
          <button
            type="button"
            onClick={onUnpick}
            className="cursor-pointer text-ink underline decoration-ink-faint underline-offset-3 hover:decoration-ink"
          >
            Show all files
          </button>
        </p>
      )}
      <ol
        ref={list}
        onScroll={({ currentTarget: box }) => {
          atEnd.current =
            box.scrollHeight - box.scrollTop - box.clientHeight <= 2;
        }}
        className="max-h-[75vh] overflow-y-auto overscroll-contain border-t border-hairline"
      >
        {steps.map(({ step, position }) => (
          <Step
            key={step.id}
            run={story.run.id}
            step={step}
            position={position}
            current={position === current}
            onShow={() => {
              player.pause();
              player.seekStep(position);
            }}
          />
        ))}
        {!steps.length && (
          <li className="py-6 text-[13px] text-ink-muted">No steps match.</li>
        )}
      </ol>
    </section>
  );
}

function Step({
  run,
  step,
  position,
  current,
  onShow,
}: {
  run: string;
  step: StoryStep;
  position: number;
  current: boolean;
  onShow(): void;
}) {
  const [open, setOpen] = useState(false);
  const words = plainWords(step.said || step.thought);
  const kind =
    step.type === "turn"
      ? activities.find((item) => item.id === activityOf(step))!.label
      : step.type === "note"
        ? "Message to it"
        : "Summarised context";
  const calls = [...step.calls].sort(
    (a, b) => Number(isTrouble(b)) - Number(isTrouble(a)) || b.ms - a.ms,
  );
  return (
    <li
      data-step={position}
      aria-current={current ? "step" : undefined}
      className={`relative border-b border-hairline [content-visibility:auto] [contain-intrinsic-size:auto_64px] ${current ? "bg-pen-wash" : ""}`}
    >
      <button
        type="button"
        aria-expanded={open}
        onClick={() => {
          onShow();
          setOpen(!open);
        }}
        className="grid w-full cursor-pointer grid-cols-[3.4rem_1fr] gap-x-2 px-1.5 py-2 text-left hover:bg-ink/4 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-pen"
      >
        <span className="flex items-start gap-0.5 pt-px font-mono text-[11px] leading-[18px] tabular-nums text-ink-muted">
          {open ? (
            <ChevronDown size={12} className="mt-[3px] shrink-0" />
          ) : (
            <ChevronRight size={12} className="mt-[3px] shrink-0" />
          )}
          {clock(startOf(step)).replace(/ [AP]M$/i, "")}
        </span>
        <span className="min-w-0">
          <span className="flex items-baseline gap-3 text-xs leading-[18px] text-ink-muted">
            <span>{kind}</span>
            <span className="ml-auto shrink-0 font-mono text-[11px] tabular-nums">
              {[
                step.ms > 0 && span(step.ms),
                step.cost >= 0.005 && `$${step.cost.toFixed(2)}`,
              ]
                .filter(Boolean)
                .join(" · ")}
            </span>
          </span>
          {words && !open && (
            <span
              className={`line-clamp-2 text-[13px] leading-[19px] ${step.said ? "text-ink" : "text-ink-muted"}`}
            >
              {words}
            </span>
          )}
          {step.error && (
            <span className="block text-[13px] text-status-danger">
              {step.error}
            </span>
          )}
          {!open &&
            calls
              .slice(0, shownCalls)
              .map((call, index) => <CallLine key={index} call={call} />)}
          {!open && calls.length > shownCalls && (
            <span className="block text-xs leading-[18px] text-ink-muted">
              and {calls.length - shownCalls} more
            </span>
          )}
        </span>
      </button>
      {open && <Detail run={run} step={step} />}
    </li>
  );
}

const isTrouble = (call: StoryCall) => call.failed || call.passed === false;

function CallLine({ call }: { call: StoryCall }) {
  return (
    <span className="flex min-w-0 items-baseline gap-2 text-[11px] leading-[18px] text-ink-muted">
      <span className="min-w-0 truncate font-mono">{call.label}</span>
      <CallResult call={call} />
    </span>
  );
}
function CallResult({ call }: { call: StoryCall }) {
  const result = call.open
    ? "no result yet"
    : call.kind === "check"
      ? call.passed === null
        ? "result unclear"
        : call.passed
          ? "passed"
          : "failed"
      : call.failed
        ? "exited with an error"
        : call.added || call.removed
          ? `+${call.added} −${call.removed}`
          : "";
  return (
    <span className="ml-auto flex shrink-0 gap-2 tabular-nums">
      {result && (
        <span
          className={
            isTrouble(call)
              ? "text-status-danger"
              : call.passed
                ? "text-status-success"
                : ""
          }
        >
          {result}
        </span>
      )}
      {call.ms >= 1000 && <span className="font-mono">{span(call.ms)}</span>}
    </span>
  );
}

function Detail({ run, step }: { run: string; step: StoryStep }) {
  const [detail, setDetail] = useState<StoryStepDetail | null>(null);
  const [error, setError] = useState("");
  // A live step gains results, so it is read again when their number changes.
  const done = step.calls.filter((call) => !call.open).length;
  useEffect(() => {
    let current = true;
    api<StoryStepDetail>(
      `/runs/${encodeURIComponent(run)}/story/${step.id}`,
    ).then(
      (answer) => current && setDetail(answer),
      (failure: Error) => current && setError(failure.message),
    );
    return () => {
      current = false;
    };
  }, [run, step.id, done]);
  if (error)
    return (
      <p
        role="alert"
        className="px-1.5 pb-3 pl-17 text-[13px] text-status-danger"
      >
        {error}
      </p>
    );
  if (!detail)
    return (
      <p className="px-1.5 pb-3 pl-17 text-[13px] text-ink-muted">Reading…</p>
    );
  return (
    <div className="space-y-3 px-1.5 pb-4 sm:pl-17">
      {detail.said && (
        <p className="max-w-[72ch] text-[14px] leading-[1.5] whitespace-pre-wrap [overflow-wrap:anywhere]">
          {detail.said}
        </p>
      )}
      {detail.thought && (
        <div className="max-w-[72ch] border-l border-hairline pl-3">
          <p className="text-xs text-ink-muted">Thinking notes</p>
          <p className="text-[13px] leading-[1.5] whitespace-pre-wrap text-ink-muted [overflow-wrap:anywhere]">
            {detail.thought}
          </p>
        </div>
      )}
      {detail.calls.map((call, index) => (
        <div key={index}>
          {step.calls[index] && (
            <p className="flex items-baseline gap-2 pb-1 text-xs text-ink-muted">
              {step.calls[index].tool}
              <CallResult call={step.calls[index]} />
            </p>
          )}
          <pre className="max-h-60 overflow-auto rounded-house bg-ink/5 p-2 font-mono text-[11.5px] leading-[1.5] whitespace-pre-wrap [overflow-wrap:anywhere]">
            {call.input}
          </pre>
          {call.output && (
            <pre className="mt-1 max-h-72 overflow-auto border-l border-hairline py-1 pl-3 font-mono text-[11.5px] leading-[1.5] whitespace-pre-wrap text-ink-muted [overflow-wrap:anywhere]">
              {call.output}
            </pre>
          )}
        </div>
      ))}
      {detail.cut && (
        <p className="text-xs text-ink-muted">
          Some of this was too long to show in full.
        </p>
      )}
    </div>
  );
}
