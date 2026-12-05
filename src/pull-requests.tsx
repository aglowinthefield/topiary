import { useEffect, useRef, useState } from "react";
import { ExternalLink, GitPullRequest } from "lucide-react";
import { api, date } from "./api.js";
import type { ListedPullRequest, PullRequestMerged } from "../shared/api.js";
import { queueCommands, type MergeMethod } from "../shared/merge-method.js";

/** A row of the pull request list (shared/api.ts); `card` is absent from older servers. */
export type PullRequest = Omit<ListedPullRequest, "card"> &
  Partial<Pick<ListedPullRequest, "card">>;

const remembered = new Map<string, PullRequest[]>();
const chip: Record<string, string> = {
  passing: "border-status-review/40 bg-status-review/10 text-status-review",
  failing: "border-status-failed/40 bg-status-failed/10 text-status-failed",
  pending:
    "border-status-interrupted/40 bg-status-interrupted/10 text-status-interrupted",
};

/** How each merge method reads in board settings. */
export const mergeMethodLabels: Record<MergeMethod, string> = {
  direct: "Merge directly",
  mergify: `Comment ${queueCommands.mergify.queue}`,
  trunk: `Comment ${queueCommands.trunk.queue}`,
};

/** What the server confirmed a merge button press did. */
const outcomeLabels: Record<PullRequestMerged["outcome"], string> = {
  merged: "Merged",
  queued: "Queued",
  posted: "Queue command posted",
  open: "Still open",
};
/** A press's result belongs to one PR (its URL names the repository) at one head; a new attempt gets the button back. */
const resultKey = (pr: PullRequest) => `${pr.url}@${pr.headRefOid}`;

/**
 * Open pull requests of one repository: CI state and a button that merges the green ones, or queues them, as the
 * board's merge method says. The button sends the PR URL, method, and head it shows; when any changed, the server refuses,
 * and the list and the board reload so the row shows what a press would do now.
 */
export function PullRequests({
  boardId,
  mergeMethod,
  highlight,
  onOpenCard,
  onBoardChanged,
}: {
  boardId: string;
  /** Null until Topiary has read main's merge config; the button waits for it. */
  mergeMethod: MergeMethod | null;
  highlight?: number | null;
  onOpenCard: (cardId: string) => void;
  onBoardChanged: () => void;
}) {
  const [pulls, setPulls] = useState<PullRequest[] | null>(
    () => remembered.get(boardId) ?? null,
  );
  const [error, setError] = useState("");
  const [mergeError, setMergeError] = useState("");
  const [outcomes, setOutcomes] = useState<
    Map<string, PullRequestMerged["outcome"]>
  >(new Map());
  const direct = mergeMethod === "direct";
  const [busy, setBusy] = useState<number | null>(null);
  const reload = useRef<() => void>(() => {});

  // Opens from the last list seen, then follows the server's background refresh.
  useEffect(() => {
    let current = true;
    let timer: ReturnType<typeof setTimeout>;
    setPulls(remembered.get(boardId) ?? null);
    setError("");
    setMergeError("");
    const load = () =>
      api<PullRequest[]>(`/boards/${boardId}/pull-requests`)
        .then((next) => {
          if (!current) return;
          remembered.set(boardId, next);
          setPulls(next);
          setError("");
        })
        .catch((err) => current && setError(String(err.message ?? err)))
        .finally(() => {
          if (current) timer = setTimeout(load, 15_000);
        });
    void load();
    reload.current = () => {
      clearTimeout(timer);
      void load();
    };
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [boardId]);
  useEffect(() => {
    if (highlight && pulls)
      document
        .querySelector(`[data-pr="${highlight}"]`)
        ?.scrollIntoView({ block: "start" });
  }, [highlight, pulls !== null]);

  const merge = async (pr: PullRequest, method: MergeMethod) => {
    setBusy(pr.number);
    setMergeError("");
    try {
      const { outcome } = await api<PullRequestMerged>(
        `/boards/${boardId}/pull-requests/${pr.number}/merge`,
        {
          method: "POST",
          body: JSON.stringify({ url: pr.url, method, head: pr.headRefOid }),
        },
      );
      setOutcomes((previous) => new Map(previous).set(resultKey(pr), outcome));
    } catch (err) {
      setMergeError(String((err as Error).message ?? err));
      // The method may have changed since this row rendered; show it as it is now.
      onBoardChanged();
    } finally {
      setBusy(null);
      // Show the PR as GitHub has it now; a new head brings the button back.
      reload.current();
    }
  };

  return (
    <div className="px-6 py-6 lg:px-10">
      {mergeError && (
        <p role="alert" className="mb-2 text-sm text-destructive">
          {mergeError}
        </p>
      )}
      {error && (
        <p role="alert" className="mb-2 text-sm text-destructive">
          {error}
        </p>
      )}
      {!error && !pulls && (
        <p className="text-sm text-muted-foreground">Loading pull requests…</p>
      )}
      {pulls && pulls.length === 0 && (
        <p className="text-sm text-muted-foreground">No open pull requests.</p>
      )}
      <ul aria-label="Pull requests" className="divide-y divide-border">
        {(pulls ?? []).map((pr) => {
          const conflicting = pr.mergeable === "CONFLICTING";
          const ready = pr.checks === "passing" && !conflicting && !pr.isDraft;
          const outcome = outcomes.get(resultKey(pr));
          return (
            <li
              key={pr.number}
              data-pr={pr.number}
              aria-current={highlight === pr.number ? "true" : undefined}
              className={`flex items-center gap-3 px-2 py-3 ${highlight === pr.number ? "bg-accent/50" : ""}`}
            >
              <GitPullRequest
                size={15}
                aria-label={pr.isDraft ? "Draft" : "Open"}
                className={`shrink-0 ${pr.isDraft ? "text-muted-foreground" : "text-status-review"}`}
              />
              <div className="min-w-0 flex-1">
                <span className="block truncate font-medium">{pr.title}</span>
                <span className="block truncate text-xs text-muted-foreground">
                  #{pr.number} · {pr.headRefName} · updated {date(pr.updatedAt)}
                </span>
              </div>
              {pr.isDraft && (
                <span className="shrink-0 text-xs text-muted-foreground">
                  Draft
                </span>
              )}
              {conflicting && (
                <span className="shrink-0 rounded border border-status-failed/40 bg-status-failed/10 px-2 py-0.5 text-xs text-status-failed">
                  Conflicts
                </span>
              )}
              {pr.checks && (
                <span
                  className={`shrink-0 rounded border px-2 py-0.5 text-xs ${chip[pr.checks] ?? "border-border text-muted-foreground"}`}
                >
                  CI {pr.checks}
                </span>
              )}
              {pr.card && (
                <button
                  onClick={() => onOpenCard(pr.card!.id)}
                  title={`Open card: ${pr.card.title}`}
                  className="max-w-40 shrink-0 truncate rounded border border-border px-2 py-0.5 text-xs hover:bg-accent/50"
                >
                  Card · {pr.card.status}
                </button>
              )}
              <a
                href={pr.url}
                target="_blank"
                rel="noreferrer"
                title="Open on GitHub"
                className="shrink-0 text-muted-foreground hover:text-foreground"
              >
                <ExternalLink size={14} aria-label="Open on GitHub" />
              </a>
              {outcome && (
                <span
                  role="status"
                  className="shrink-0 whitespace-nowrap text-xs text-muted-foreground"
                >
                  {outcomeLabels[outcome]}
                </span>
              )}
              {/* After "Still open" nothing happened, so the button stays. */}
              {(!outcome || outcome === "open") && (
                <button
                  disabled={!ready || !mergeMethod || busy === pr.number}
                  onClick={() => mergeMethod && void merge(pr, mergeMethod)}
                  title={
                    !mergeMethod
                      ? "Topiary has not read how this repository merges pull requests yet"
                      : !ready
                        ? "Needs passing CI, no conflicts, not a draft"
                        : mergeMethod === "direct"
                          ? `Squash-merges the pull request at ${pr.headRefOid.slice(0, 12)}`
                          : `Comments ${queueCommands[mergeMethod].queue} on the pull request`
                  }
                  className="w-24 shrink-0 rounded-md bg-primary px-2 py-1 text-xs text-primary-foreground disabled:opacity-40"
                >
                  {busy === pr.number
                    ? direct
                      ? "Merging…"
                      : "Queuing…"
                    : direct
                      ? "Merge"
                      : "Queue merge"}
                </button>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}
