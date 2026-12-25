import { useCallback, useEffect, useMemo, useRef } from "react";
import type { RunStory } from "../../shared/run-story.js";
import type { Moment } from "./moments.js";
import { lapseTime, realTime } from "./playback.js";
import type { Player } from "./player.js";
import {
  activities,
  activityOf,
  clock,
  startOf,
  type Tally,
} from "./reading.js";
import { useWidth } from "./use-width.js";

const laneHeight = 14;
const pinSpace = 26;
const costHeight = 34;
const axisHeight = 18;

const laneTones: Record<string, string> = {
  look: "var(--color-status-info)",
  change: "var(--grow-mid)",
  check: "var(--color-status-success)",
  run: "var(--color-ink-faint)",
  help: "var(--color-status-other)",
  say: "var(--color-ink)",
};
export const momentTones: Record<Moment["tone"], string> = {
  neutral: "var(--color-status-neutral)",
  danger: "var(--color-status-danger)",
  warning: "var(--color-status-warning)",
  success: "var(--color-status-success)",
  pen: "var(--color-pen)",
};

const minutes = 60_000;
const tickSteps = [1, 2, 5, 10, 15, 30, 60, 120, 240].map((n) => n * minutes);

/** The whole run on one line of real time: what each reply did, the commands it waited on, and the money as it went. */
export function Strip({
  story,
  tally,
  player,
  moments,
  picked,
  onMoment,
}: {
  story: RunStory;
  tally: Tally;
  player: Player;
  moments: Moment[];
  picked: number | null;
  onMoment(moment: Moment): void;
}) {
  const [box, width] = useWidth();
  const head = useRef<HTMLDivElement>(null);
  const slider = useRef<HTMLDivElement>(null);
  const { playback } = player;
  const gutter = width < 560 ? 70 : 84;
  const plotWidth = Math.max(1, width - gutter - 46);
  const { start } = tally;
  const length = Math.max(1000, tally.end - start);
  const xOf = useCallback(
    (at: number) =>
      gutter + Math.max(0, Math.min(1, (at - start) / length)) * plotWidth,
    [gutter, start, length, plotWidth],
  );
  const lanes = useMemo(() => {
    const used = new Set(
      story.steps.flatMap((step) =>
        step.type === "turn"
          ? [activityOf(step), ...step.calls.map((call) => call.kind)]
          : [],
      ),
    );
    return activities.filter((activity) => used.has(activity.id));
  }, [story.steps]);
  const lanesTop = pinSpace;
  const costTop = lanesTop + lanes.length * laneHeight + 6;
  const height = costTop + costHeight + axisHeight;

  useEffect(() => {
    const place = () => {
      const at = realTime(playback, player.t);
      if (head.current)
        head.current.style.transform = `translateX(${xOf(at)}px)`;
      if (slider.current) {
        slider.current.setAttribute("aria-valuenow", player.t.toFixed(1));
        slider.current.setAttribute("aria-valuetext", clock(at));
      }
    };
    place();
    return player.onDraw(place);
  });

  const drawing = useMemo(() => {
    if (!width) return null;
    const laneY = (id: string) =>
      lanesTop + lanes.findIndex((lane) => lane.id === id) * laneHeight + 3;
    const marks: React.ReactNode[] = [];
    let cost = 0;
    let line = `M${xOf(start)},${costTop + costHeight}`;
    const costs = story.steps.map((step) =>
      step.type === "turn" ? step.cost : 0,
    );
    const total = costs.reduce((sum, value) => sum + value, 0) || 1;
    story.steps.forEach((step, index) => {
      if (step.type !== "turn") return;
      const from = startOf(step),
        activity = activityOf(step);
      const faded =
        picked !== null &&
        !step.calls.some(
          (call) =>
            call.looks.includes(picked) || call.changes.includes(picked),
        );
      const y = laneY(activity);
      marks.push(
        <rect
          key={step.id}
          x={xOf(from)}
          y={y}
          width={Math.max(1.5, xOf(from + step.ms) - xOf(from))}
          height={laneHeight - 5}
          fill={laneTones[activity]}
          opacity={faded ? 0.15 : 1}
        />,
      );
      step.calls.forEach((call, nth) => {
        const wide =
          xOf(Date.parse(call.startedAt) + call.ms) -
          xOf(Date.parse(call.startedAt));
        const failed = call.kind === "check" && call.passed === false;
        if (wide < 1.5 && !failed) return;
        marks.push(
          <rect
            key={`${step.id}-${nth}`}
            x={xOf(Date.parse(call.startedAt))}
            y={laneY(call.kind) + (failed ? 0 : 2.5)}
            width={Math.max(2.5, wide)}
            height={failed ? laneHeight - 5 : laneHeight - 10}
            fill={failed ? "var(--color-status-danger)" : laneTones[call.kind]}
            opacity={faded ? 0.12 : failed ? 0.85 : 0.5}
          />,
        );
      });
      cost += costs[index];
      const x = xOf(from + step.ms).toFixed(1);
      line += `H${x}V${(costTop + costHeight - (cost / total) * (costHeight - 5)).toFixed(1)}`;
    });
    line += `H${xOf(tally.end).toFixed(1)}`;
    const step =
      tickSteps.find((size) => (length / size) * 52 <= plotWidth) ??
      tickSteps.at(-1)!;
    const ticks: React.ReactNode[] = [];
    for (let at = Math.ceil(start / step) * step; at <= tally.end; at += step)
      ticks.push(
        <g key={at}>
          <line
            x1={xOf(at)}
            x2={xOf(at)}
            y1={lanesTop}
            y2={costTop + costHeight}
            stroke="var(--color-hairline)"
            strokeDasharray="1 3"
          />
          <text
            x={xOf(at)}
            y={height - 4}
            textAnchor="middle"
            className="fill-ink-muted font-mono text-[11px]"
          >
            {clock(at).replace(/ [AP]M$/i, "")}
          </text>
        </g>,
      );
    return (
      <svg width={width} height={height} aria-hidden="true" className="block">
        {ticks}
        {lanes.map((lane) => (
          <text
            key={lane.id}
            x={0}
            y={laneY(lane.id) + 9}
            className="fill-ink-muted text-[11px]"
          >
            {lane.label}
          </text>
        ))}
        {marks}
        <text
          x={0}
          y={costTop + costHeight - 1}
          className="fill-ink-muted text-[11px]"
        >
          Cost so far
        </text>
        <path
          d={`${line}V${costTop + costHeight}H${xOf(start)}Z`}
          fill="var(--color-ink-faint)"
          opacity={0.22}
        />
        <path d={line} fill="none" stroke="var(--color-ink-muted)" />
        <text
          x={xOf(tally.end) + 5}
          y={costTop + 9}
          className="fill-ink font-mono text-[11px]"
        >
          ${tally.cost.toFixed(2)}
        </text>
      </svg>
    );
  }, [
    story.steps,
    tally,
    width,
    lanes,
    picked,
    costTop,
    length,
    start,
    lanesTop,
    height,
    xOf,
    plotWidth,
  ]);

  // Numbered marks shuffle right when they would cover each other, and a line leads back to the true time.
  const pins = useMemo(() => {
    const placed: { moment: Moment; x: number; left: number }[] = [];
    for (const moment of moments) {
      const x = xOf(moment.at);
      const before = placed.at(-1)?.left ?? -Infinity;
      placed.push({ moment, x, left: Math.max(x, before + 21) });
    }
    let limit = width - 10;
    for (const pin of [...placed].reverse()) {
      pin.left = Math.min(pin.left, limit);
      limit = pin.left - 21;
    }
    return placed;
  }, [moments, width, xOf]);

  const scrub = (clientX: number) => {
    const left = slider.current!.getBoundingClientRect().left;
    const share = (clientX - left) / plotWidth;
    player.pause();
    player.seek(lapseTime(playback, start + share * length));
  };
  return (
    <div ref={box} className="relative select-none" style={{ height }}>
      {width > 0 && (
        <>
          {drawing}
          <svg
            width={width}
            height={pinSpace}
            aria-hidden="true"
            className="pointer-events-none absolute inset-x-0 top-0"
          >
            {pins.map(({ moment, x, left }) => (
              <line
                key={moment.key}
                x1={left}
                y1={19}
                x2={x}
                y2={pinSpace}
                stroke={momentTones[moment.tone]}
              />
            ))}
          </svg>
          <div
            ref={slider}
            role="slider"
            tabIndex={0}
            aria-label="Time in the run"
            aria-valuemin={0}
            aria-valuemax={Number(playback.length.toFixed(1))}
            aria-valuenow={0}
            onPointerDown={(event) => {
              event.currentTarget.setPointerCapture(event.pointerId);
              scrub(event.clientX);
            }}
            onPointerMove={(event) => {
              if (event.buttons & 1) scrub(event.clientX);
            }}
            className="absolute cursor-col-resize touch-pan-y focus-visible:outline-2 focus-visible:outline-pen"
            style={{
              left: gutter,
              width: plotWidth,
              top: pinSpace,
              height: height - pinSpace - axisHeight,
            }}
          />
          <div
            ref={head}
            aria-hidden="true"
            className="pointer-events-none absolute left-0 w-0 border-l-2 border-pen"
            style={{
              top: pinSpace - 4,
              height: height - pinSpace - axisHeight + 4,
            }}
          />
          {pins.map(({ moment, left }, index) => (
            <button
              key={moment.key}
              type="button"
              tabIndex={-1}
              title={moment.title}
              aria-label={`${index + 1}. ${moment.title}`}
              onClick={() => onMoment(moment)}
              className="absolute top-0 size-[19px] -translate-x-1/2 cursor-pointer rounded-full border bg-paper font-mono text-[11px] leading-none text-ink hover:bg-ink hover:text-paper"
              style={{
                left,
                borderColor: momentTones[moment.tone],
                borderStyle: moment.basis === "pattern" ? "dashed" : "solid",
              }}
            >
              {index + 1}
            </button>
          ))}
        </>
      )}
    </div>
  );
}
