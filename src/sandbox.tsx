import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { ExternalLink } from "lucide-react";
import type { SandboxJournal } from "../shared/api.js";
import { ago, api, date } from "./api.js";
import { Button } from "./components/ui/button";
import { ListRow } from "./components/ui/card";
import { Markdown } from "./markdown-view.js";
import { PageHeader } from "./page-header.js";
import { Section } from "./today.js";

type Journals = Record<
  string,
  { journal: SandboxJournal | null; error: string }
>;
type Entry = SandboxJournal["entries"][number];

const pollMs = 15_000;

/** The journals of these boards, kept up to date. A board is absent until its first answer. */
export function useSandboxJournals(boardIds: string[]): Journals {
  const [journals, setJournals] = useState<Journals>({});
  const key = boardIds.join(" ");
  useEffect(() => {
    let current = true;
    let timer: ReturnType<typeof setTimeout>;
    const load = async (id: string) => {
      let answer: SandboxJournal | null = null;
      let error = "";
      try {
        answer = await api<SandboxJournal | null>(`/boards/${id}/sandbox`);
      } catch (err) {
        error = err instanceof Error ? err.message : String(err);
      }
      if (!current) return;
      setJournals((previous) => {
        const known = previous[id];
        const next = {
          // An answer without entries is no journal; a failed poll keeps the last one.
          journal: error
            ? (known?.journal ?? null)
            : answer?.entries
              ? answer
              : null,
          error,
        };
        // Keeping the same object spares the open entry a new parse and render.
        return JSON.stringify(known) === JSON.stringify(next)
          ? previous
          : { ...previous, [id]: next };
      });
    };
    const poll = async () => {
      await Promise.all(key.split(" ").filter(Boolean).map(load));
      if (current) timer = setTimeout(poll, pollMs);
    };
    void poll();
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [key]);
  return journals;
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
const entryHref = (entry: Entry) => `#${encodeURIComponent(entry.id)}`;

/** What agents wrote in a repository's lab (docs/specs/sandbox.md). The open entry is named after the # in the URL. */
export function Sandbox({
  repo,
  state,
}: {
  repo: string;
  state: Journals[string] | undefined;
}) {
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
    <div ref={top} className="scroll-mt-(--titlebar-h)">
      <Page repo={repo} state={state} open={open} />
    </div>
  );
}

function Page({
  repo,
  state,
  open,
}: {
  repo: string;
  state: Journals[string] | undefined;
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
  const talk = journal.talkUrl && (
    <Button asChild variant="text">
      <a href={journal.talkUrl} target="_blank" rel="noreferrer">
        Talk to the agents <ExternalLink aria-hidden="true" />
      </a>
    </Button>
  );
  const problem = state.error && (
    <p role="alert" className="px-6 pb-4 text-sm text-destructive lg:px-10">
      {state.error}
    </p>
  );
  if (open) {
    const entry = journal.entries.find((item) => item.id === open);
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
          actions={talk}
        />
        {problem}
        <article className="px-6 pb-20 lg:px-10">
          {entry ? (
            <EntryBody entry={entry} />
          ) : (
            <p className="text-sm text-ink-muted">
              It was deleted, renamed or moved to another branch.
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
        actions={talk}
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
        </Section>
        <Section title="Journal" count={journal.entries.length}>
          {!journal.entries.length && (
            <p className="py-2.5 text-sm text-ink-muted">No entries yet.</p>
          )}
          <ul aria-label="Journal entries">
            {journal.entries.map((entry) => (
              <li key={entry.id}>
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

function EntryBody({ entry }: { entry: Entry }) {
  if (entry.markdown === null)
    return (
      <img src={entry.image ?? ""} alt={entry.title} className="max-w-full" />
    );
  // The page's title is the entry's first heading, so the text starts after it.
  const text = entry.markdown.replace(/^\s*#{1,6} [^\n]*(?:\n|$)/, "");
  return <Markdown source={text} file={entry} className="markdown-page" />;
}

const Repo = ({ path }: { path: string }) => (
  <span className="break-all normal-case">{path}</span>
);
/** A branch's name in its own case, which small print would raise. */
const Branch = ({ name }: { name: string }) => (
  <span className="break-all text-ink normal-case">{name}</span>
);
