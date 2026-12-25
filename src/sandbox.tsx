import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import type { SandboxJournal } from "../shared/api.js";
import { ago, api, date } from "./api.js";
import { ListRow } from "./components/ui/card";
import { Markdown } from "./markdown-view.js";
import { PageHeader } from "./page-header.js";
import {
  entryHref,
  entryId,
  sandboxFileUrl,
  sandboxMarkdownFile,
  withoutTitle,
} from "./sandbox-files.js";
import { Section } from "./today.js";

type Entry = SandboxJournal["entries"][number];

const pollMs = 15_000;

/** Runs `load` now and every 15 s after it ends, until the returned function is called. */
function poll(load: (current: () => boolean) => Promise<void>): () => void {
  let current = true;
  let timer: ReturnType<typeof setTimeout>;
  const run = async () => {
    await load(() => current);
    if (current) timer = setTimeout(run, pollMs);
  };
  void run();
  return () => {
    current = false;
    clearTimeout(timer);
  };
}
const readJournal = async (board: string) => {
  const journal = await api<SandboxJournal | null>(`/boards/${board}/sandbox`);
  return journal?.entries ? journal : null;
};

/** The names of these boards' Sandbox tabs, for the sidebar. A board without a lab has none. */
export function useSandboxNames(boardIds: string[]): Record<string, string> {
  const [names, setNames] = useState<Record<string, string>>({});
  const key = boardIds.join(" ");
  useEffect(
    () =>
      poll(async (current) => {
        const read = await Promise.all(
          key
            .split(" ")
            .filter(Boolean)
            .map(async (id) => {
              try {
                return [id, (await readJournal(id))?.name] as const;
              } catch {
                return [id, null] as const;
              }
            }),
        );
        if (!current()) return;
        // A failed read keeps the name the board had.
        setNames((previous) =>
          Object.fromEntries(
            read.flatMap(([id, name]) => {
              const shown = name === null ? previous[id] : name;
              return shown === undefined ? [] : [[id, shown]];
            }),
          ),
        );
      }),
    [key],
  );
  return names;
}

type State = { journal: SandboxJournal | null; error: string };
function useJournal(board: string): State | undefined {
  const [state, setState] = useState<State>();
  useEffect(
    () =>
      poll(async (current) => {
        let journal: SandboxJournal | null = null;
        let error = "";
        try {
          journal = await readJournal(board);
        } catch (err) {
          error = err instanceof Error ? err.message : String(err);
        }
        if (!current()) return;
        setState((previous) => {
          const next = {
            journal: error ? (previous?.journal ?? null) : journal,
            error,
          };
          // Keeping the same object spares the open entry a new parse and render.
          return JSON.stringify(previous) === JSON.stringify(next)
            ? previous
            : next;
        });
      }),
    [board],
  );
  return state;
}

const onHash = (changed: () => void) => {
  window.addEventListener("hashchange", changed);
  window.addEventListener("popstate", changed);
  return () => {
    window.removeEventListener("hashchange", changed);
    window.removeEventListener("popstate", changed);
  };
};
const openId = () => {
  try {
    return decodeURIComponent(location.hash.slice(1));
  } catch {
    return "";
  }
};

/** What agents wrote in a repository's lab (docs/specs/sandbox.md). The open entry is named after the # in the URL. */
export function Sandbox({ board, repo }: { board: string; repo: string }) {
  const state = useJournal(board);
  const open = useSyncExternalStore(onHash, openId);
  // An entry opens at its top, below the sidebar on a phone, and going back finds the list where it was left.
  const top = useRef<HTMLDivElement>(null);
  const listScroll = useRef(0);
  useLayoutEffect(() => {
    if (!open) {
      window.scrollTo(0, listScroll.current);
      const remember = () => {
        listScroll.current = window.scrollY;
      };
      window.addEventListener("scroll", remember);
      return () => window.removeEventListener("scroll", remember);
    }
    top.current?.scrollIntoView();
  }, [open]);
  return (
    <div
      ref={top}
      // An open entry is a screen tall before its text arrives, so it can be scrolled to at once and stays put.
      className="scroll-mt-(--titlebar-h) data-open:min-h-dvh"
      data-open={open || undefined}
    >
      <Page board={board} repo={repo} state={state} open={open} />
    </div>
  );
}

function Page({
  board,
  repo,
  state,
  open,
}: {
  board: string;
  repo: string;
  state: State | undefined;
  open: string;
}) {
  const journal = state?.journal;
  if (!journal)
    return (
      <>
        <PageHeader title="Sandbox" above={<Repo path={repo} />} />
        <p
          role={state?.error ? "alert" : "status"}
          className="max-w-[44rem] px-6 pb-10 text-sm text-ink-muted lg:px-10"
        >
          {!state
            ? "Reading the lab branches…"
            : state.error || "No lab branch here has a docs/lab/ folder."}
        </p>
      </>
    );
  const problem = state.error && (
    <p role="alert" className="px-6 pb-4 text-sm text-destructive lg:px-10">
      {state.error}
    </p>
  );
  if (open) {
    const entry = journal.entries.find((item) => entryId(item) === open);
    return (
      <>
        <PageHeader
          title={
            <span className="min-w-0">
              {entry?.title ?? "This entry is gone"}
            </span>
          }
          above={
            <a href="#" className="hover:text-ink hover:underline">
              ← {journal.name}
            </a>
          }
          below={
            entry && (
              <>
                <Branch name={entry.branch} />
                <time dateTime={entry.changedAt}>{date(entry.changedAt)}</time>
                <span className="break-all normal-case">{entry.path}</span>
              </>
            )
          }
        />
        {problem}
        <article className="px-6 pb-20 lg:px-10">
          {entry ? (
            <EntryBody
              key={open}
              board={board}
              entry={entry}
              entries={journal.entries}
            />
          ) : (
            <p className="text-sm text-ink-muted">
              It was deleted, renamed or moved to another branch, or newer
              entries took its place in the list.
            </p>
          )}
        </article>
      </>
    );
  }
  return (
    <>
      <PageHeader
        title={<span className="min-w-0">{journal.name}</span>}
        above={<Repo path={repo} />}
      />
      {problem}
      <div className="max-w-[52rem] px-6 pb-20 lg:px-10">
        <Section title="Lab branches" count={journal.branches.length}>
          <ul>
            {journal.branches.map((branch) => (
              <li key={branch.name}>
                <ListRow
                  title={
                    <span className="font-normal break-words">
                      {branch.message || "No commit message"}
                    </span>
                  }
                  meta={
                    <span className="flex flex-wrap gap-x-4 gap-y-1">
                      <Branch name={branch.name} />
                      <time
                        dateTime={branch.committedAt}
                        title={date(branch.committedAt)}
                        className="normal-case"
                      >
                        {ago(branch.committedAt)} ago
                      </time>
                      {branch.open && (
                        <span className="break-all normal-case">
                          {branch.open.url ? (
                            <a
                              href={branch.open.url}
                              target="_blank"
                              rel="noreferrer"
                              className="text-pen underline underline-offset-2"
                            >
                              {branch.open.text}
                            </a>
                          ) : (
                            branch.open.text
                          )}
                        </span>
                      )}
                    </span>
                  }
                />
              </li>
            ))}
          </ul>
          {journal.moreBranches && (
            <More>Only the latest {journal.branches.length} are read.</More>
          )}
        </Section>
        <Section title="Journal" count={journal.entries.length}>
          {!journal.entries.length && (
            <p className="py-2.5 text-sm text-ink-muted">No entries yet.</p>
          )}
          <ul aria-label="Journal entries">
            {journal.entries.map((entry) => (
              <li key={entryId(entry)}>
                <ListRow
                  title={
                    <a
                      href={entryHref(entry)}
                      className="block text-base break-words hover:underline"
                    >
                      {entry.title}
                    </a>
                  }
                  meta={
                    <span className="flex flex-wrap gap-x-4 gap-y-1">
                      <Branch name={entry.branch} />
                      <time
                        dateTime={entry.changedAt}
                        title={date(entry.changedAt)}
                        className="normal-case"
                      >
                        {ago(entry.changedAt)} ago
                      </time>
                    </span>
                  }
                />
              </li>
            ))}
          </ul>
          {journal.moreEntries && <More>Older entries aren't listed.</More>}
          {journal.skipped.length > 0 && (
            <ul
              aria-label="Skipped files"
              className="mt-4 space-y-1 text-xs break-words text-ink-muted"
            >
              {journal.skipped.map((file) => (
                <li key={`${file.branch}:${file.path}`}>
                  Skipped <code>{file.path}</code> on <code>{file.branch}</code>
                  : it {file.reason}.
                </li>
              ))}
            </ul>
          )}
        </Section>
      </div>
    </>
  );
}

/** Reads the entry's text, again whenever the entry changes. */
function EntryBody({
  board,
  entry,
  entries,
}: {
  board: string;
  entry: Entry;
  entries: Entry[];
}) {
  const { branch, path, title, changedAt } = entry;
  const [text, setText] = useState<string>();
  const [error, setError] = useState("");
  useEffect(() => {
    const stop = new AbortController();
    fetch(sandboxFileUrl(board, branch, path), { signal: stop.signal })
      .then(async (response) => {
        const body = await response.text();
        if (!response.ok) throw new Error("This entry couldn't be read.");
        setText(body);
        setError("");
      })
      .catch((err) => {
        if (!stop.signal.aborted)
          setError(err instanceof Error ? err.message : String(err));
      });
    return () => stop.abort();
  }, [board, branch, path, changedAt]);
  const file = useMemo(
    () => sandboxMarkdownFile(board, { branch, path }, entries),
    [board, branch, path, entries],
  );
  return (
    <>
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      {text === undefined ? (
        !error && (
          <p role="status" className="text-sm text-ink-muted">
            Reading the entry…
          </p>
        )
      ) : (
        <Markdown
          source={withoutTitle(text, title)}
          file={file}
          className="markdown-page"
        />
      )}
    </>
  );
}

const More = ({ children }: { children: ReactNode }) => (
  <p className="mt-3 text-xs text-ink-muted">{children}</p>
);
const Repo = ({ path }: { path: string }) => (
  <span className="break-all normal-case">{path}</span>
);
/** A branch's name in its own case, which small print would raise. */
const Branch = ({ name }: { name: string }) => (
  <span className="break-all text-ink normal-case">{name}</span>
);
