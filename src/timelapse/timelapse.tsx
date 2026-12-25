import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ArrowLeft, Pause, Play } from "lucide-react";
import type { RunStory } from "../../shared/run-story.js";
import { api, date } from "../api.js";
import { Button } from "../components/ui/button";
import { PageHeader } from "../page-header.js";
import { formatRoute, nurseryPath, visit } from "../route.js";
import { findMoments, pickMoments, type Moment } from "./moments.js";
import { playbackOf } from "./playback.js";
import { usePlayer, usePlayerStep, type Player } from "./player.js";
import {
  asOf,
  clock,
  fileName,
  plural,
  span,
  tallyRun,
  type Tally,
} from "./reading.js";
import { describeFile, Stage } from "./stage.js";
import { Steps } from "./steps.js";
import { momentTones, Strip } from "./strip.js";

const pollMs = 2000;
const topMoments = 9;

/** The run's story, asked for again while the run goes. */
function useStory(run: string) {
  const [story, setStory] = useState<RunStory | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    let request: AbortController | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stop = () => {
      clearTimeout(timer);
      request?.abort();
    };
    const load = async () => {
      if (document.hidden) return;
      request = new AbortController();
      const { signal } = request;
      try {
        const next = await api<RunStory>(
          `/runs/${encodeURIComponent(run)}/story`,
          { signal },
        );
        if (signal.aborted) return;
        setStory(asOf(next, Date.now()));
        if (next.run.status === "running") {
          timer = setTimeout(load, pollMs);
          return;
        }
      } catch (failure) {
        if (signal.aborted) return;
        setError((failure as Error).message);
      }
      document.removeEventListener("visibilitychange", visibility);
    };
    const visibility = () => {
      stop();
      if (!document.hidden) void load();
    };
    document.addEventListener("visibilitychange", visibility);
    void load();
    return () => {
      stop();
      document.removeEventListener("visibilitychange", visibility);
    };
  }, [run]);
  return { story, error };
}

export function Timelapse({ run }: { run: string }) {
  const { story, error } = useStory(run);
  const top = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    top.current?.scrollIntoView();
  }, []);
  return (
    <div ref={top} className="lapse min-h-dvh pb-16">
      <div className="px-6 pt-6 lg:px-10">
        <Button asChild variant="text" size="sm">
          <a href={nurseryPath(run)} onClick={visit}>
            <ArrowLeft /> Back to Nursery
          </a>
        </Button>
      </div>
      {story ? (
        <RunPage story={story} error={error} />
      ) : (
        <p
          role={error ? "alert" : "status"}
          className="px-6 py-10 text-[13px] text-ink-muted lg:px-10"
        >
          {error || "Reading the run…"}
        </p>
      )}
    </div>
  );
}

function RunPage({ story, error }: { story: RunStory; error: string }) {
  const live = story.run.status === "running";
  const [picked, setPicked] = useState<number | null>(null);
  const [all, setAll] = useState(false);
  const tally = useMemo(() => tallyRun(story), [story]);
  const found = useMemo(() => findMoments(story), [story]);
  const top = useMemo(() => pickMoments(found, topMoments), [found]);
  const playback = useMemo(() => playbackOf(story, top), [story, top]);
  const player = usePlayer(playback);
  const moments = all ? found : top;
  const { run, card } = story;
  const pickedFile = tally.files.find((file) => file.index === picked);
  const toMoment = (moment: Moment) => {
    player.pause();
    player.seekStep(moment.step);
  };

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement;
      if (
        event.metaKey ||
        event.ctrlKey ||
        event.altKey ||
        target.closest("input, textarea, select, [role=dialog], [role=menu]")
      )
        return;
      const step = usefulStep(player, event.key);
      if (event.key === " ") {
        // Space on a focused button is that button's press.
        if (live || target.closest("button, a, summary")) return;
        player.toggle();
      } else if (step !== null) {
        player.pause();
        player.seek(step);
      } else return;
      event.preventDefault();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [player, live]);

  return (
    <>
      <PageHeader
        title={
          <span className="min-w-0 text-balance [overflow-wrap:anywhere] max-sm:text-[30px]">
            {card.title}
          </span>
        }
        above={
          <>
            <span>Attempt {run.attempt}</span>
            <time dateTime={run.startedAt}>{date(run.startedAt)}</time>
            {run.agent && (
              <span className="break-all normal-case">{run.agent}</span>
            )}
          </>
        }
        actions={
          card.board && (
            <Button asChild variant="secondary">
              <a
                href={formatRoute({
                  view: "board",
                  boardId: card.board,
                  cardId: card.id,
                })}
                onClick={visit}
              >
                Open card
              </a>
            </Button>
          )
        }
      />
      <div className="px-6 lg:px-10">
        {error && (
          <p role="alert" className="pb-3 text-[13px] text-status-danger">
            {error}
          </p>
        )}
        {(run.status === "failed" ||
          run.status === "interrupted" ||
          run.error) && (
          <p className="mb-3 text-sm text-status-danger [overflow-wrap:anywhere]">
            <strong>Run {run.status}</strong>
            {run.error && `: ${run.error}`}
          </p>
        )}
        {story.partial && (
          <p className="mb-3 text-sm text-ink-muted">
            Partial session. Some steps or calls are missing.
          </p>
        )}
        {!story.steps.length ? (
          <p className="text-[15px]">
            {story.recorded
              ? "Nothing has been written to this run's session yet."
              : "This run’s session is unavailable."}
          </p>
        ) : (
          <>
            <Summary tally={tally} live={live} partial={story.partial} />
            <div className="mt-5">
              <Stage
                story={story}
                player={player}
                files={tally.files}
                live={live}
                now={tally.end}
                picked={pickedFile?.index ?? null}
                onPick={setPicked}
              />
            </div>
            <div className="flex min-h-12 flex-wrap items-center gap-x-4 gap-y-1 py-2">
              {!live && <PlayButton player={player} />}
              {pickedFile ? (
                <p className="min-w-0 text-[13px] [overflow-wrap:anywhere]">
                  <span className="font-mono text-xs">{pickedFile.path}</span>
                  <span className="text-ink-muted">
                    {" "}
                    {describeFile(pickedFile)}
                  </span>
                </p>
              ) : (
                <Legend outside={tally.files.some((file) => file.outside)} />
              )}
            </div>
            <Strip
              story={story}
              tally={tally}
              player={player}
              moments={top}
              picked={pickedFile?.index ?? null}
              onMoment={toMoment}
            />
            <div className="mt-8 grid gap-x-10 gap-y-8 xl:grid-cols-[minmax(0,5fr)_minmax(0,7fr)]">
              <Moments
                moments={moments}
                numbers={top}
                more={found.length - top.length}
                all={all}
                onAll={() => setAll(!all)}
                player={player}
                onMoment={toMoment}
              />
              <Steps
                story={story}
                player={player}
                picked={pickedFile?.index ?? null}
                onUnpick={() => setPicked(null)}
              />
            </div>
          </>
        )}
      </div>
    </>
  );
}

/** Left and right go one step back or on; Home and End go to the run's ends. Null for other keys. */
function usefulStep(player: Player, key: string): number | null {
  const { beats, length } = player.playback;
  const at = beats.filter((beat) => beat.from <= player.t).length - 1;
  const seen = (index: number) => {
    const beat = beats[Math.max(0, Math.min(beats.length - 1, index))];
    return beat ? Math.max(beat.from, beat.to - 0.001) : 0;
  };
  if (key === "ArrowRight") return seen(at + 1);
  if (key === "ArrowLeft") return seen(at - 1);
  if (key === "Home") return 0;
  if (key === "End") return length;
  return null;
}

function PlayButton({ player }: { player: Player }) {
  usePlayerStep(player);
  return (
    <Button
      variant="main"
      onClick={player.toggle}
      title={player.playing ? "Pause (Space)" : "Play (Space)"}
      className="min-w-42"
    >
      {player.playing ? <Pause /> : <Play />}
      {player.playing
        ? "Pause"
        : player.t < player.playback.length
          ? "Keep watching"
          : `Watch it in ${Math.round(player.playback.length)} seconds`}
    </Button>
  );
}

const listed = (parts: string[]) =>
  parts.length < 2
    ? parts.join("")
    : `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}`;

function Summary({
  tally,
  live,
  partial,
}: {
  tally: Tally;
  live: boolean;
  partial: boolean;
}) {
  const inside = tally.files.filter((file) => !file.outside);
  const changed = inside
    .filter((file) => file.changes)
    .sort((a, b) => b.changes - a.changes);
  const length = tally.end - tally.start;
  const did = [
    `named ${plural(inside.length, "file")}`,
    `changed ${changed.length || "none"}${changed.length && changed[0].changes !== changed[1]?.changes ? ` (mostly ${fileName(changed[0].path)})` : ""}`,
    tally.checks
      ? `ran ${plural(tally.checks, "check")}${tally.checksFailed ? `, ${tally.checksFailed} of them failing` : ""}`
      : "",
  ].filter(Boolean);
  const parts = [
    { label: "taking in new context", value: tally.spent.taken },
    { label: "rereading its context", value: tally.spent.remembered },
    { label: "thinking and writing", value: tally.spent.written },
  ].sort((a, b) => b.value - a.value);
  return (
    <div className="max-w-[78ch] space-y-1.5 text-[15px] leading-[1.5] [overflow-wrap:anywhere] max-sm:text-sm">
      <p>
        {partial
          ? "In the recorded steps it "
          : live
            ? `Going for ${span(length)}. So far it has `
            : `In ${span(length)} it `}
        {listed(did)}. It spent {span(tally.replying)} on replies and{" "}
        {span(tally.running)} waiting for commands.
      </p>
      {tally.cost > 0 && (
        <p className="text-ink-muted">
          <span className="text-ink">${tally.cost.toFixed(2)}</span> went on{" "}
          {listed(
            parts.map((part) => `${part.label} ($${part.value.toFixed(2)})`),
          )}
          .
          {tally.extra >= 0.01 && (
            <>
              {" "}
              Helpers, summaries and keeping the cache warm cost another{" "}
              <span className="text-ink">${tally.extra.toFixed(2)}</span>, which
              the card's total leaves out.
            </>
          )}
        </p>
      )}
    </div>
  );
}

/** What the garden's shapes stand for, in the order they matter. */
function Legend({ outside }: { outside: boolean }) {
  return (
    <p className="max-w-[88ch] flex-1 basis-80 text-xs leading-[1.45] text-ink-muted">
      Each plant is a file, in the order it came up: a sprout was only read, and
      a full plant was changed. Hedges are code, sunflowers tests, lavender
      writing, mushrooms data and settings
      {outside ? "; pots are files outside the repository" : ""}. It rains while
      the last check stands failed.
    </p>
  );
}

function Moments({
  moments,
  numbers,
  more,
  all,
  onAll,
  player,
  onMoment,
}: {
  moments: Moment[];
  numbers: Moment[];
  more: number;
  all: boolean;
  onAll(): void;
  player: Player;
  onMoment(moment: Moment): void;
}) {
  const step = usePlayerStep(player);
  const current = moments.filter((moment) => moment.step <= step).at(-1);
  return (
    <section aria-labelledby="lapse-moments" className="min-w-0">
      <div className="small-print mb-2 flex items-center gap-3">
        <h2 id="lapse-moments">Moments</h2>
        <i aria-hidden="true" className="flex-1 border-t border-ink" />
        <span className="tabular-nums text-ink-muted">{moments.length}</span>
      </div>
      {!moments.length && (
        <p className="py-2 text-[13px] text-ink-muted">Nothing stood out.</p>
      )}
      <ol>
        {moments.map((moment) => {
          const number = numbers.findIndex((item) => item.key === moment.key);
          return (
            <li key={moment.key} className="border-b border-hairline">
              <button
                type="button"
                aria-current={moment === current ? "step" : undefined}
                onClick={() => onMoment(moment)}
                className="grid w-full cursor-pointer grid-cols-[1.6rem_1fr] gap-x-2 px-1.5 py-2 text-left hover:bg-ink/4 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-pen aria-[current]:bg-pen-wash"
              >
                <span
                  aria-hidden="true"
                  className="mt-px grid size-[19px] place-items-center rounded-full border font-mono text-[11px] leading-none"
                  style={{
                    borderColor: momentTones[moment.tone],
                    borderStyle:
                      moment.basis === "pattern" ? "dashed" : "solid",
                  }}
                >
                  {number >= 0 ? number + 1 : ""}
                </span>
                <span className="min-w-0">
                  <span className="flex items-baseline gap-2">
                    <span className="min-w-0 text-[14px] leading-[20px] font-medium [overflow-wrap:anywhere]">
                      {moment.title}
                    </span>
                    <span className="ml-auto shrink-0 font-mono text-[11px] tabular-nums text-ink-muted">
                      {clock(moment.at)}
                    </span>
                  </span>
                  <span className="line-clamp-3 text-[13px] leading-[19px] text-ink-muted [overflow-wrap:anywhere]">
                    {moment.quoted ? `“${moment.detail}”` : moment.detail}
                    {moment.basis === "pattern" && (
                      <span className="text-status-danger"> A guess.</span>
                    )}
                  </span>
                </span>
              </button>
            </li>
          );
        })}
      </ol>
      {more > 0 && (
        <Button variant="text" size="sm" className="mt-2" onClick={onAll}>
          {all ? "Show fewer" : `Show ${more} more`}
        </Button>
      )}
      <p className="mt-2 max-w-[60ch] text-xs leading-[1.45] text-ink-muted">
        Quotes are the agent's own words, picked by wording. A dashed number is
        a guess from the pattern of steps and can be wrong. The rest is
        recorded.
      </p>
    </section>
  );
}
