import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
} from "react";
import { MultiFileDiff } from "@pierre/diffs/react";
import { Pause, Play, RotateCw } from "lucide-react";
import type { LoopDetail, LoopRow } from "../shared/api.js";
import { api, date } from "./api.js";
import { Badge } from "./components/ui/badge";
import { Button } from "./components/ui/button";
import { ListRow } from "./components/ui/card";
import { Input, Select, Textarea } from "./components/ui/input";
import { confirmAction } from "./confirm.js";
import { ErrorMessage } from "./error-message.js";
import { Grow, spread } from "./grow.js";
import {
  formatSchedule,
  loopDays,
  parseSchedule,
  scheduleText,
  type LoopDay,
} from "./loop-schedule.js";
import { Markdown } from "./markdown-view.js";
import { PageHeader } from "./page-header.js";
import { diffCSS, diffSurface, useThemeType } from "./review.js";
import { visit } from "./route.js";
import { Section } from "./today.js";

type Send = (body: Record<string, string>) => Promise<boolean>;

/** One recurring agent loop: what it does, when, and how each run went. Its instructions and schedule can be changed. */
export function LoopPage({ name }: { name: string }) {
  const path = `/loops/${encodeURIComponent(name)}`;
  const [loop, setLoop] = useState<LoopDetail>();
  const [error, setError] = useState("");
  const [stale, setStale] = useState("");
  const [busy, setBusy] = useState(false);
  // An answer that was asked for before or during a change would show the page as it was.
  const changes = useRef({ count: 0, open: false });
  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      const asked = changes.current.count;
      const current = () =>
        !controller.signal.aborted &&
        !changes.current.open &&
        asked === changes.current.count;
      try {
        const next = await api<LoopDetail>(path, { signal: controller.signal });
        if (current()) {
          setLoop(next);
          setStale("");
        }
      } catch (failure) {
        if (current()) setStale((failure as Error).message);
      }
      if (!controller.signal.aborted)
        timer = setTimeout(() => void poll(), 10_000);
    };
    void poll();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [path]);
  const send: Send = async (body) => {
    changes.current = { count: changes.current.count + 1, open: true };
    setBusy(true);
    setError("");
    try {
      const next = await api<LoopDetail>(path, {
        method: "POST",
        body: JSON.stringify(body),
      });
      setLoop(next);
      setStale("");
      return true;
    } catch (failure) {
      setError((failure as Error).message);
      return false;
    } finally {
      changes.current = { count: changes.current.count + 1, open: false };
      setBusy(false);
    }
  };
  const top = useRef<HTMLDivElement>(null);
  // On a phone the sidebar sits above the page.
  useLayoutEffect(() => {
    if (window.matchMedia("(max-width: 1023px)").matches)
      top.current?.scrollIntoView();
  }, []);
  const row = stale ? undefined : loop?.row;
  const running = row?.kind === "running" || row?.kind === "queued";
  const ended =
    !!loop?.stopped.length && (loop.stopped.length > 1 || !loop.restarts);
  return (
    <div ref={top}>
      <PageHeader
        title={name}
        above={
          <a
            href="/today"
            onClick={visit}
            className="underline underline-offset-4"
          >
            Today
          </a>
        }
        below={loop && <State loop={loop} row={row} ended={ended} />}
        actions={
          loop && (
            <>
              <Button
                variant="main"
                disabled={busy || running || ended}
                onClick={async () => {
                  if (
                    await confirmAction(`Start a run of ${name} now?`, {
                      confirmLabel: "Run now",
                    })
                  )
                    await send({ action: "run" });
                }}
              >
                <Play />
                {running ? "Running" : "Run now"}
              </Button>
              {loop.restarts && loop.stopped.length > 0 && (
                <Button
                  disabled={busy}
                  onClick={() => void send({ action: "restart" })}
                >
                  <RotateCw />
                  Restart {loop.stopped.join(" and ")}
                </Button>
              )}
              {!ended && (
                <Button
                  disabled={busy}
                  onClick={() =>
                    void send({ action: loop.paused ? "resume" : "pause" })
                  }
                >
                  {loop.paused ? <RotateCw /> : <Pause />}
                  {loop.paused ? "Resume" : "Pause"}
                </Button>
              )}
            </>
          )
        }
      />
      <div className="@container px-6 pb-20 lg:px-10">
        {(error || stale) && (
          <div role="alert" className="mb-4 text-sm text-destructive">
            <ErrorMessage
              error={error || `Can't read this loop now: ${stale}`}
            />
          </div>
        )}
        {!loop && !stale && (
          <p className="text-sm text-ink-muted">Reading the loop…</p>
        )}
        {loop && (
          <>
            <p className="max-w-prose text-base">{loop.about}.</p>
            <div className="grid grid-cols-[minmax(0,1fr)] gap-x-10 @min-[64rem]:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
              <Instructions key={name} loop={loop} busy={busy} send={send} />
              <div className="min-w-0">
                <Section title="Settings" count="">
                  <Schedule loop={loop} busy={busy} send={send} />
                  {loop.answers && (
                    <ListRow title="You answer in" meta={loop.answers} />
                  )}
                  {loop.ends && (
                    <ListRow title="Stops by itself" meta={loop.ends} />
                  )}
                </Section>
                <Section title="Past runs" count={loop.runs.length}>
                  {loop.runs.length === 0 && (
                    <p className="py-2.5 text-sm text-ink-muted">
                      No finished runs yet.
                    </p>
                  )}
                  <ul>
                    {loop.runs.map((run) => (
                      <li
                        key={`${run.at}${run.half}`}
                        className="border-b border-hairline py-2.5"
                      >
                        <p className="small-print text-ink-muted">
                          {date(run.at)}
                          {run.half && ` · ${run.half}`}
                        </p>
                        <p className="mt-1 text-sm break-words">
                          {run.summary || "Finished without a summary."}
                        </p>
                      </li>
                    ))}
                  </ul>
                </Section>
                <Section title="Limits" count="">
                  <p className="py-2.5 text-sm text-ink-muted">
                    This script enforces the loop's limits. You can't edit it
                    here.
                  </p>
                  <details>
                    <summary className="cursor-pointer font-mono text-xs break-all">
                      {loop.limits.path}
                    </summary>
                    <pre className="mt-2 max-h-[32rem] overflow-auto bg-[var(--code-background)] p-3 font-mono text-[11.5px] leading-5">
                      {loop.limits.text}
                    </pre>
                  </details>
                </Section>
              </div>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

function State({
  loop,
  row,
  ended,
}: {
  loop: LoopDetail;
  row?: LoopRow;
  ended: boolean;
}) {
  if (ended && row?.kind !== "running")
    return <span>Stopped by its off rule</span>;
  if (loop.paused && row?.kind !== "running") return <span>Paused</span>;
  if (!row) return <span>{scheduleText(loop.schedule)}</span>;
  return (
    <>
      <span className="flex items-center gap-2">
        {row.kind === "running" && <Grow offset={spread(loop.name)} />}
        {row.tone === "wrong" ? (
          <Badge tone="danger">{row.state}</Badge>
        ) : (
          row.state
        )}
      </span>
      {row.also &&
        (row.tone === "you" ? (
          <Badge tone="warning">{row.also}</Badge>
        ) : (
          <span>{row.also}</span>
        ))}
    </>
  );
}

function Schedule({
  loop,
  busy,
  send,
}: {
  loop: LoopDetail;
  busy: boolean;
  send: Send;
}) {
  const [editing, setEditing] = useState(false);
  // The form keeps the shape it opened with, whatever a later reading says.
  const [simple, setSimple] = useState(() => parseSchedule(loop.schedule));
  const [day, setDay] = useState<LoopDay>("");
  const [time, setTime] = useState("");
  const [expression, setExpression] = useState("");
  if (!editing)
    return (
      <ListRow
        title="Schedule"
        meta={`${scheduleText(loop.schedule)} ${loop.zone}`}
        actions={
          <Button
            size="sm"
            onClick={() => {
              const now = parseSchedule(loop.schedule);
              setSimple(now);
              setDay(now?.day ?? "");
              setTime(now?.time ?? "");
              setExpression(loop.schedule);
              setEditing(true);
            }}
          >
            Change schedule
          </Button>
        }
      />
    );
  const save = async (schedule: string) => {
    if (await send({ action: "schedule", schedule })) setEditing(false);
  };
  return (
    <form
      className="border-b border-hairline py-2.5"
      onSubmit={(event: FormEvent) => {
        event.preventDefault();
        void save(simple ? formatSchedule(day, time) : expression.trim());
      }}
    >
      <p className="text-sm font-medium">Schedule ({loop.zone})</p>
      <div className="mt-2 flex flex-wrap items-center gap-2">
        {simple ? (
          <>
            <Select
              aria-label="Day"
              value={day}
              onChange={(event) => setDay(event.target.value as LoopDay)}
            >
              {Object.entries(loopDays).map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </Select>
            <Input
              aria-label="Time"
              type="time"
              required
              className="w-auto"
              value={time}
              onChange={(event) => setTime(event.target.value)}
            />
          </>
        ) : (
          <Input
            aria-label="systemd calendar expression"
            required
            value={expression}
            onChange={(event) => setExpression(event.target.value)}
          />
        )}
      </div>
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <Button type="submit" size="sm" disabled={busy}>
          Save schedule
        </Button>
        <Button
          type="button"
          size="sm"
          variant="text"
          onClick={() => setEditing(false)}
        >
          Cancel
        </Button>
        <Button
          type="button"
          size="sm"
          variant="text"
          disabled={busy}
          onClick={() => void save("")}
        >
          Use the original
        </Button>
      </div>
    </form>
  );
}

/** An edit, with the text it started `from` and that text's hash. */
type Draft = { text: string; from: string; hash: string };

function Instructions({
  loop,
  busy,
  send,
}: {
  loop: LoopDetail;
  busy: boolean;
  send: Send;
}) {
  const { path, text, hash, published } = loop.instructions;
  // Kept for the tab, so opening a card doesn't lose an edit.
  const key = `topiary-loop-draft:${loop.name}`;
  const [draft, setDraft] = useState<Draft | null>(() => {
    try {
      return JSON.parse(sessionStorage.getItem(key) ?? "null");
    } catch {
      return null;
    }
  });
  const [reviewing, setReviewing] = useState(false);
  const saved = (sent: Draft) => {
    setDraft(null);
    setReviewing(false);
    try {
      // This page may have been left and opened again, with a newer edit, while the save ran.
      if (sessionStorage.getItem(key) === JSON.stringify(sent))
        sessionStorage.removeItem(key);
    } catch {
      /* Nothing was stored. */
    }
  };
  const change = (next: Draft | null) => {
    setDraft(next);
    try {
      if (next) sessionStorage.setItem(key, JSON.stringify(next));
      else sessionStorage.removeItem(key);
    } catch {
      /* The edit still lives in the page. */
    }
    if (!next) setReviewing(false);
  };
  const themeType = useThemeType();
  const options = useMemo(
    () => ({
      theme: { dark: "pierre-dark", light: "pierre-light" } as const,
      themeType,
      diffStyle: "unified" as const,
      diffIndicators: "classic" as const,
      hunkSeparators: "metadata" as const,
      lineDiffType: "word-alt" as const,
      overflow: "wrap" as const,
      disableFileHeader: true,
      unsafeCSS: diffCSS,
    }),
    [themeType],
  );
  const changed = !!draft && draft.text !== draft.from;
  return (
    <Section title="Instructions" count="">
      <p className="py-2 font-mono text-xs break-all text-ink-muted">{path}</p>
      {!draft && (
        <>
          <Button onClick={() => change({ text, hash, from: text })}>
            Edit instructions
          </Button>
          {/* The block at the top is for agents to find the skill by. */}
          <Markdown
            className="mt-4"
            source={text.replace(/^---\n[\s\S]*?\n---\n/, "")}
          />
        </>
      )}
      {draft && (
        <>
          {draft.hash !== hash && (
            <p role="status" className="mb-2 text-sm">
              The instructions changed after you started this edit. Copy your
              changes, then discard the edit to start from the new text.
            </p>
          )}
          {reviewing ? (
            <div className="max-h-[36rem] overflow-auto border border-ink bg-[var(--code-background)]">
              <MultiFileDiff
                oldFile={{ name: "instructions.md", contents: draft.from }}
                newFile={{ name: "instructions.md", contents: draft.text }}
                options={options}
                style={diffSurface}
              />
            </div>
          ) : (
            <Textarea
              aria-label="Instructions"
              className="min-h-[36rem] font-mono text-xs leading-5"
              value={draft.text}
              onChange={(event) =>
                change({ ...draft, text: event.target.value })
              }
            />
          )}
          <p className="mt-2 text-sm text-ink-muted">
            {published
              ? `Saving publishes this text to ${published} on GitHub. The next run uses it.`
              : "The next run uses the saved text. The old text is kept on the server."}
          </p>
          <div className="mt-2 flex flex-wrap items-center gap-2">
            {reviewing ? (
              <>
                <Button
                  variant="main"
                  disabled={busy || draft.hash !== hash}
                  onClick={async () => {
                    if (
                      await send({
                        action: "save",
                        hash: draft.hash,
                        text: draft.text,
                      })
                    )
                      saved(draft);
                  }}
                >
                  {published ? "Save and publish" : "Save instructions"}
                </Button>
                <Button disabled={busy} onClick={() => setReviewing(false)}>
                  Keep editing
                </Button>
              </>
            ) : (
              <Button
                variant="main"
                disabled={!changed}
                onClick={() => setReviewing(true)}
              >
                Review changes
              </Button>
            )}
            <Button
              variant="text"
              disabled={busy}
              onClick={async () => {
                if (
                  !changed ||
                  (await confirmAction("Discard this edit?", {
                    confirmLabel: "Discard edit",
                  }))
                )
                  change(null);
              }}
            >
              Discard edit
            </Button>
          </div>
        </>
      )}
    </Section>
  );
}
