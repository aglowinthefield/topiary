import {
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent,
} from "react";
import type { RunStory } from "../../shared/run-story.js";
import {
  drawGarden,
  groundOf,
  layBed,
  readPalette,
  standBy,
  type Cat,
  type Palette,
} from "./garden.js";
import {
  captionAt,
  doingAt,
  doingNow,
  realTime,
  weatherAt,
  type Doing,
} from "./playback.js";
import { usePlayerStep, type Player } from "./player.js";
import { clock, firstSentences, plural, type FileTally } from "./reading.js";
import { useWidth } from "./use-width.js";

const skyCss = 104;

const doingLabels: Record<Doing["activity"], string> = {
  think: "Working out a reply",
  say: "Writing back",
  look: "Reading",
  change: "Changing",
  check: "Checking",
  run: "Running a command",
  help: "With a helper",
  wait: "Waiting for a command",
  pack: "Summarising its context",
};

/** Redraws when the theme, mode or system colours change, since a canvas holds colours and not variables. */
function usePalette(element: HTMLElement | null) {
  const [palette, setPalette] = useState<Palette | null>(null);
  useEffect(() => {
    if (!element) return;
    const update = () => setPalette(readPalette(element));
    update();
    const observer = new MutationObserver(update);
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["class", "data-theme", "style"],
    });
    return () => observer.disconnect();
  }, [element]);
  return palette;
}

export function describeFile(file: FileTally): string {
  const parts = [
    file.changes ? `changed in ${plural(file.changes, "reply")}` : "",
    file.added || file.removed ? `+${file.added} −${file.removed} lines` : "",
    file.looks ? `read in ${plural(file.looks, "reply")}` : "",
    file.outside ? "outside the repository" : "",
  ];
  return parts.filter(Boolean).join(", ");
}

export function Stage({
  story,
  player,
  files,
  live: running,
  now,
  picked,
  onPick,
}: {
  story: RunStory;
  player: Player;
  files: FileTally[];
  live: boolean;
  /** The moment a live run is shown at. */
  now: number;
  picked: number | null;
  onPick(file: number | null): void;
}) {
  const atEnd = useSyncExternalStore(player.watch, player.atEnd);
  const live = running && atEnd && !story.partial;
  const [box, width] = useWidth();
  const [canvas, setCanvas] = useState<HTMLCanvasElement | null>(null);
  const [hovered, setHovered] = useState<number | null>(null);
  const [focused, setFocused] = useState(0);
  const palette = usePalette(canvas);
  const { playback } = player;
  const bed = useMemo(
    () => (width ? layBed(files, width, skyCss) : null),
    [files, width],
  );
  const cat = useRef<Cat>({ x: 9, row: 0, lift: 0, left: false });
  const labels = useRef<HTMLDivElement>(null);
  const clockLine = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    if (!canvas || !bed || !palette) return;
    const context = canvas.getContext("2d");
    if (!context) return;
    const still = matchMedia("(prefers-reduced-motion: reduce)");
    const plots = new Map(bed.plots.map((plot) => [plot.file.index, plot]));
    let last = performance.now(),
      tick = 0,
      frame = 0;
    const draw = () => {
      const time = performance.now();
      const dt = Math.min(0.1, (time - last) / 1000);
      last = time;
      const moving = (player.playing || live) && !still.matches;
      if (moving) tick += dt;
      const looks = new Map<number, number>();
      const changes = new Map<number, number>();
      const fresh = new Map<number, number>();
      for (const touch of playback.touches) {
        if (!live && touch.t > player.t) break;
        const counts = touch.changed ? changes : looks;
        counts.set(touch.file, (counts.get(touch.file) ?? 0) + 1);
        if (moving && !live) fresh.set(touch.file, player.t - touch.t);
      }
      const doing = live ? doingNow(story) : doingAt(story, playback, player.t);
      // With no file in hand the cat stays where the last one was.
      let at = doing?.file != null ? plots.get(doing.file) : undefined;
      if (!at)
        for (let index = playback.touches.length - 1; index >= 0; index--) {
          const touch = playback.touches[index];
          if (!live && touch.t > player.t) continue;
          at = plots.get(touch.file);
          if (at) break;
        }
      const place = at ? standBy(at, cat.current.x) : { x: 9, left: false };
      const row = at?.row ?? 0;
      const far = Math.abs(place.x - cat.current.x);
      let walking = false;
      if (!moving) cat.current = { ...place, row, lift: 0 };
      else {
        if (row !== cat.current.row) {
          cat.current.row = row;
          cat.current.lift = 12;
        }
        cat.current.lift = Math.max(0, cat.current.lift - dt * 90);
        walking = far > 2;
        cat.current.x += (place.x - cat.current.x) * (1 - Math.exp(-dt * 11));
        if (walking) cat.current.left = place.x < cat.current.x;
        else cat.current.left = place.left;
      }
      drawGarden(context, palette, {
        bed,
        looks,
        changes,
        fresh,
        cat: cat.current,
        walking,
        activity: doing?.activity ?? "think",
        passed:
          story.partial && player.atEnd()
            ? null
            : ((live ? playback.weather.at(-1) : weatherAt(playback, player.t))
                ?.passed ?? null),
        tick,
        picked: hovered ?? picked,
        ghost: !live,
      });
      // A name comes up with its plant, so the names don't give the run away.
      for (const label of labels.current?.children ?? []) {
        const file = Number((label as HTMLElement).dataset.file);
        (label as HTMLElement).style.visibility =
          looks.has(file) || changes.has(file) ? "" : "hidden";
      }
      if (clockLine.current)
        clockLine.current.textContent = clock(
          live ? now : realTime(playback, player.t),
        );
    };
    draw();
    const stop = player.onDraw(draw);
    const loop = () => {
      if (performance.now() - last >= 80) draw();
      frame = requestAnimationFrame(loop);
    };
    if (live && !still.matches) frame = requestAnimationFrame(loop);
    return () => {
      stop();
      cancelAnimationFrame(frame);
    };
  }, [
    canvas,
    bed,
    palette,
    player,
    playback,
    story,
    picked,
    hovered,
    live,
    now,
  ]);

  const move = (event: KeyboardEvent) => {
    if (!bed) return;
    const by = { ArrowRight: 1, ArrowLeft: -1 }[event.key];
    if (!by) return;
    event.preventDefault();
    event.stopPropagation();
    const next = Math.max(0, Math.min(bed.plots.length - 1, focused + by));
    setFocused(next);
    (event.currentTarget.children[next] as HTMLElement | undefined)?.focus();
  };
  const named = bed?.plots.find((plot) => plot.file.index === hovered);
  return (
    <div className="lapse-stage relative border-y border-ink" ref={box}>
      {bed && (
        <>
          <canvas
            ref={setCanvas}
            width={bed.width}
            height={bed.height}
            aria-hidden="true"
            className="block [image-rendering:pixelated]"
            style={{
              width: bed.width * bed.scale,
              height: bed.height * bed.scale,
            }}
          />
          <Sky
            story={story}
            player={player}
            live={live}
            clockLine={clockLine}
          />
          <div ref={labels} aria-hidden="true">
            {bed.labels
              .filter((label) => !named || label.plot.row !== named.row)
              .map(({ plot, text, left, width }) => (
                <span
                  key={plot.file.index}
                  data-file={plot.file.index}
                  className="pointer-events-none absolute truncate text-center font-mono text-[11px] leading-[16px] text-ink-muted"
                  style={{
                    left,
                    width,
                    top: (groundOf(bed, plot.row) + 3) * bed.scale,
                  }}
                >
                  {text}
                </span>
              ))}
          </div>
          {named && (
            <span
              aria-hidden="true"
              className="pointer-events-none absolute z-10 max-w-1/2 truncate rounded-house bg-ink px-1.5 font-mono text-[11px] leading-[16px] whitespace-nowrap text-paper"
              style={{
                top: (groundOf(bed, named.row) + 3) * bed.scale,
                ...(named.x * bed.scale > width / 2
                  ? { right: Math.max(0, width - (named.x + 14) * bed.scale) }
                  : { left: Math.max(0, (named.x - 14) * bed.scale) }),
              }}
            >
              {named.name}
            </span>
          )}
          <div role="group" aria-label="Files it named" onKeyDown={move}>
            {bed.plots.map((plot, index) => (
              <button
                key={plot.file.index}
                type="button"
                tabIndex={index === focused ? 0 : -1}
                aria-pressed={picked === plot.file.index}
                aria-label={`${plot.file.path}: ${describeFile(plot.file)}`}
                onFocus={() => {
                  setFocused(index);
                  setHovered(plot.file.index);
                }}
                onBlur={() => setHovered(null)}
                onPointerEnter={() => setHovered(plot.file.index)}
                onPointerLeave={() => setHovered(null)}
                onClick={() =>
                  onPick(picked === plot.file.index ? null : plot.file.index)
                }
                className="absolute cursor-pointer rounded-house focus-visible:outline-2 focus-visible:outline-pen"
                style={{
                  left: (plot.x - plot.width / 2) * bed.scale,
                  width: plot.width * bed.scale,
                  top: (groundOf(bed, plot.row) - 24) * bed.scale,
                  height: 27 * bed.scale,
                }}
              />
            ))}
          </div>
          {bed.hidden > 0 && (
            <p className="pb-1 text-right text-xs text-ink-muted">
              {plural(bed.hidden, "smaller file")} not drawn
            </p>
          )}
        </>
      )}
    </div>
  );
}

/** The words over the garden: the time, what it is doing, and the last thing it wrote. */
function Sky({
  story,
  player,
  live,
  clockLine,
}: {
  story: RunStory;
  player: Player;
  live: boolean;
  clockLine: React.RefObject<HTMLSpanElement | null>;
}) {
  usePlayerStep(player);
  const { playback } = player;
  // The step changes too rarely to name each command in it, so this follows the drawing.
  const [replay, setDoing] = useState<Doing>(() =>
    doingAt(story, playback, player.t),
  );
  useEffect(() => {
    if (live) return;
    const update = () =>
      setDoing((before) => {
        const next = doingAt(story, playback, player.t);
        return before.activity === next.activity && before.label === next.label
          ? before
          : next;
      });
    update();
    return player.onDraw(update);
  }, [player, playback, story, live]);
  const doing = live ? doingNow(story) : replay;
  const lastSaid = live
    ? story.steps.filter((step) => step.type === "turn" && step.said).at(-1)
    : undefined;
  const caption = live
    ? lastSaid && {
        text: firstSentences(lastSaid.said, 170),
        source: "said" as const,
      }
    : captionAt(playback, player.t);
  const weather = live
    ? playback.weather.at(-1)
    : weatherAt(playback, player.t);
  const over = !live && player.atEnd();
  if (over && story.partial) return null;
  return (
    <div
      className="absolute inset-x-0 top-0 flex items-start justify-between gap-4 pt-2.5"
      style={{ height: skyCss }}
    >
      <div className="min-w-0 max-w-[62ch]">
        <p className="flex min-w-0 items-baseline gap-2 text-xs text-ink-muted">
          <span
            ref={clockLine}
            className="shrink-0 font-mono tabular-nums text-ink"
          />
          <span className="shrink-0">
            {over ? "The end" : doing && doingLabels[doing.activity]}
          </span>
          {!over && doing?.label && (
            <span className="truncate font-mono text-[11px]">
              {doing.label}
            </span>
          )}
        </p>
        {caption && (
          <p
            key={caption.text}
            className="lapse-words mt-1 line-clamp-3 text-[15px] leading-[1.4] text-ink sm:line-clamp-2 sm:text-[17px]"
          >
            {caption.text}
            {caption.source !== "said" && (
              <span className="ml-1.5 text-xs text-ink-muted">
                {caption.source === "note" ? "sent to it" : "thinking notes"}
              </span>
            )}
          </p>
        )}
      </div>
      <p className="shrink-0 pt-11 text-right text-[11px] leading-[1.3] text-ink-muted sm:max-w-52">
        {weather && weather.passed !== null && (
          <>
            <span className={weather.passed ? "" : "text-status-danger"}>
              {weather.passed ? "Last check passed" : "Last check failed"}
            </span>
            <span className="hidden truncate font-mono sm:block">
              {weather.check}
            </span>
          </>
        )}
      </p>
    </div>
  );
}
