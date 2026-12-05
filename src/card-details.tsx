import { useEffect, useRef, useState, type CSSProperties } from "react";
import { checkBeforeReady, turnIntoPlans } from "./ready-check.js";
import {
  Check,
  Copy,
  Maximize2,
  Minimize2,
  Pencil,
  Square,
} from "lucide-react";
import { api } from "./api.js";
import {
  AgentBadge,
  AttemptList,
  CostBadge,
  SendBackBadge,
} from "./attempts.js";
import { CardHistory, type CardHistoryEntry } from "./card-history.js";
import { CardAttachments, RunAttachments } from "./attachments.js";
import { DiscussionPanel } from "./discussion.js";
import { CardLinks, Markdown } from "./markdown-view.js";
import { formatRoute } from "./route.js";
import { Button } from "./components/ui/button";
import { Badge } from "./components/ui/badge";
import { Card as HouseCard } from "./components/ui/card";
import { Checkbox } from "./components/ui/checkbox";
import { Input, Select, Textarea } from "./components/ui/input";
import { Tabs, TabsList, TabsTrigger } from "./components/ui/navigation";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "./dialog.js";
import {
  followUpKey,
  followUpRun,
  followUps,
  reviewerFollowUps,
  type FollowUp,
  type FollowUpDecision,
} from "./follow-ups.js";
import { parsePlan } from "./plan.js";
import { MergeConflictPanel, ReviewPanel } from "./review.js";
import { PullRequestDialog } from "./pr-dialog.js";
import { ErrorMessage } from "./error-message.js";
import { CloseCardDialog } from "./close-card.js";
import {
  PRIORITY_MAX,
  PRIORITY_MIN,
  parsePriorityInput,
  needsYourReview,
  reviewActionLabels,
  type AutoReviewJob,
  type TopiarySettings,
  statusTone,
  type Card,
  type MergeConflict,
  type ReviewComment,
  type ReviewDiff,
  type Run,
  type Status,
} from "./model.js";
import { MainReset, type MainRecovery } from "./local-merges.js";
import type {
  ApprovalState,
  DraftProgress,
  Published,
  ReviewFingerprint,
} from "../shared/api.js";
import {
  findingHeading,
  findingPlace,
  readCriteria,
  readFindings,
} from "../shared/findings.js";
import {
  asPushProgress,
  PushProgressPanel,
  type PushProgress,
} from "./push-progress.js";
import { confirmAction, confirmRun } from "./confirm.js";

type Props = {
  boardId: string;
  /** The board's integration mode; github-pr approves by opening a pull request. */
  integration?: "local" | "github-pr";
  card: Card | undefined;
  /** The cards on this card's board that the page has loaded, for naming and choosing dependencies. */
  boardCards: Card[];
  onOpenCard: (id: string) => void;
  /** Opens the repository's Pull requests page on this card's PR; absent when the remote has none. */
  onOpenPullRequest?: () => void;
  settings: TopiarySettings | null;
  conflict: MergeConflict | undefined;
  onClose: () => void;
  onEdit: (card: Card) => void;
  onRefresh: () => void;
  /** Shows a card the server just returned without waiting for the next poll. */
  onCardUpdated: (card: Card) => void;
  onError: (message: string) => void;
  onConflict: (conflict: MergeConflict | null) => void;
  /** Set while reviewing cards one at a time from Today. */
  queue?: { position: number; total: number; onNext: () => void };
};

export function CardDetails({
  boardId,
  integration = "local",
  card,
  boardCards,
  onOpenCard,
  onOpenPullRequest,
  settings,
  conflict: mergeConflict,
  onClose,
  onEdit,
  onRefresh,
  onCardUpdated,
  onError,
  onConflict,
  queue,
}: Props) {
  const cardId = card?.id;
  const [runs, setRuns] = useState<Run[]>([]);
  const [comments, setComments] = useState<ReviewComment[]>([]);
  const [autoJobs, setAutoJobs] = useState<AutoReviewJob[]>([]);
  /**
   * The batch of clicks waiting to be saved, per run. A batch holds clicks made on one list, the checklist
   * `generation` a re-review moves on: saves go to the server one at a time in click order, each naming the checklist
   * revision the last answer gave, and the server refuses an older one (409). A click on a list a re-review replaced,
   * identical or not, starts a new batch. `ticked` is what the person sees until the last save answers.
   */
  const tickQueues = useRef(
    new Map<
      string,
      {
        chain: Promise<void>;
        pending: number;
        revision: number;
        generation: number;
        ticked: string;
        failed: boolean;
      }
    >(),
  );
  /** Unsaved ticks shown over the confirmed list, per run, only while no re-review has replaced the list they were made on. */
  const [unsaved, setUnsaved] = useState<
    Record<string, { generation: number; ticked: string }>
  >({});
  const [copiedCardId, setCopiedCardId] = useState<string | null>(null);
  const [closing, setClosing] = useState(false);
  const [expandedDetails, setExpandedDetails] = useState(false);
  const [tab, setTab] = useState<
    "overview" | "reviews" | "attempts" | "discuss" | "details"
  >("overview");
  const [reply, setReply] = useState("");
  useEffect(() => {
    setTab("overview");
    setReply("");
  }, [cardId]);
  const [sideWidth, setSideWidth] = useState(
    () => Number(localStorage.getItem("topiary-side-width")) || 900,
  );
  const [smallScreen, setSmallScreen] = useState(
    () => window.matchMedia("(max-width: 1023px)").matches,
  );
  const [review, setReview] = useState<ReviewDiff | null>(null);
  const [reviewError, setReviewError] = useState("");
  const [reviewRefresh, setReviewRefresh] = useState(0);
  const [mainRecovery, setMainRecovery] = useState<MainRecovery | null>(null);
  useEffect(() => setMainRecovery(null), [cardId]);
  const [approvalPending, setApprovalPending] = useState(false);
  const [pushProgress, setPushProgress] = useState<PushProgress | null>(null);
  const [history, setHistory] = useState<CardHistoryEntry[]>([]);
  useEffect(() => setHistory([]), [cardId]);
  useEffect(() => setPushProgress(null), [cardId]);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [prDialog, setPrDialog] = useState(false);
  // A PR draft already started for this diff (before a close or refresh): the button reopens it.
  const [draftStarted, setDraftStarted] = useState(false);
  const [reload, setReload] = useState(0);
  const refresh = () => {
    setReload((value) => value + 1);
    onRefresh();
  };
  useEffect(() => {
    if (!copiedCardId) return;
    const timer = window.setTimeout(() => setCopiedCardId(null), 2000);
    return () => window.clearTimeout(timer);
  }, [copiedCardId]);
  useEffect(() => {
    const query = window.matchMedia("(max-width: 1023px)");
    const update = () => setSmallScreen(query.matches);
    query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  }, []);
  useEffect(() => {
    if (!cardId) return;
    let current = true;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const [attempts, approval, annotations, jobs, push, events] =
          await Promise.all([
            api<Run[]>(`/boards/${boardId}/cards/${cardId}/runs`),
            api<ApprovalState>(`/boards/${boardId}/cards/${cardId}/approval`),
            api<ReviewComment[]>(`/boards/${boardId}/cards/${cardId}/comments`),
            api<AutoReviewJob[]>(
              `/boards/${boardId}/cards/${cardId}/auto-review`,
            ),
            api<PushProgress | null>(
              `/boards/${boardId}/cards/${cardId}/push-progress`,
            ),
            api<CardHistoryEntry[]>(
              `/boards/${boardId}/cards/${cardId}/history`,
            ),
          ]);
        if (current) {
          setHistory(events);
          setPushProgress(asPushProgress(push));
          setRuns(attempts);
          setApprovalPending(approval.pending);
          setComments(annotations);
          setAutoJobs((current) =>
            jobs.map((job) =>
              newerChecklist(
                current.find((item) => item.runId === job.runId),
                job,
              ),
            ),
          );
        }
      } catch (err) {
        if (current) {
          setError(String(err));
          onError(String(err));
        }
      } finally {
        if (current) timer = setTimeout(() => void poll(), 2000);
      }
    };
    void poll();
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [boardId, cardId, reload]);
  useEffect(() => {
    if (!cardId || card?.status !== "review") {
      setReview(null);
      setReviewError("");
      return;
    }
    let active = true;
    setReview(null);
    setReviewError("");
    void api<Omit<ReviewDiff, "cardId">>(
      `/boards/${boardId}/cards/${cardId}/review`,
    )
      .then((diff) => {
        if (active) setReview({ ...diff, cardId });
      })
      .catch((err) => {
        if (active)
          setReviewError(err instanceof Error ? err.message : String(err));
      });
    return () => {
      active = false;
    };
  }, [boardId, cardId, card?.status, reviewRefresh]);
  // The diff is a snapshot. Watch its fingerprint so a change in the worktree or main is announced
  // instead of surfacing later as a failed Approve. Never reload on its own: a comment may be half typed.
  const [reviewStale, setReviewStale] = useState(false);
  const loadedFingerprint =
    review && review.cardId === cardId ? review.fingerprint : null;
  useEffect(() => {
    setReviewStale(false);
    if (!cardId || !loadedFingerprint) return;
    let active = true;
    const timer = setInterval(() => {
      void api<ReviewFingerprint>(
        `/boards/${boardId}/cards/${cardId}/review?fingerprint`,
      )
        .then((next) => {
          if (active && next.fingerprint !== loadedFingerprint)
            setReviewStale(true);
        })
        .catch(() => {});
    }, 4000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [boardId, cardId, loadedFingerprint]);
  const currentReview = review?.cardId === cardId ? review : null;
  const reviewFingerprint = currentReview?.fingerprint;
  useEffect(() => {
    setDraftStarted(false);
    if (!cardId || !reviewFingerprint || !boardId) return;
    let current = true;
    // Older servers name the diff a draft was started for; current ones leave it out, so only the dialog sets it.
    api<DraftProgress & { fingerprint?: string | null }>(
      `/boards/${boardId}/cards/${cardId}/pr-draft`,
    )
      .then((job) => {
        if (current) setDraftStarted(job.fingerprint === reviewFingerprint);
      })
      .catch(() => {});
    return () => {
      current = false;
    };
  }, [boardId, cardId, reviewFingerprint]);
  const currentComments = comments.filter((item) => item.cardId === cardId);
  /** A run's job as the person sees it: the confirmed list with any unsaved ticks over it. */
  const shownJob = (job: AutoReviewJob | undefined) => {
    const pending = job && unsaved[job.runId];
    return job &&
      pending &&
      pending.generation === (job.humanChecksGeneration ?? 0)
      ? { ...job, humanChecksTicked: pending.ticked }
      : job;
  };
  const reviewEntries = [...runs]
    .sort((a, b) => b.attempt - a.attempt)
    .map((run) => ({
      attempt: run.attempt,
      job: shownJob(autoJobs.find((job) => job.runId === run.id)),
      requested: currentComments.filter(
        (item) => item.runId === run.id && item.state === "requested",
      ),
    }))
    .filter((item) => item.job || item.requested.length);
  // The diff lives in this tab, so a card in review has it even when no agent review ever ran.
  const hasReviews = reviewEntries.length > 0 || card?.status === "review";
  const hasAttempts = runs.length > 0;
  useEffect(() => {
    if (
      (tab === "reviews" && !hasReviews) ||
      (tab === "attempts" && !hasAttempts)
    )
      setTab("overview");
  }, [tab, hasReviews, hasAttempts]);
  const changesRequested =
    card?.status === "review" &&
    currentComments.some(
      (item) => item.runId === runs[0]?.id && item.state === "requested",
    );
  const reviewDecisionPending =
    card?.status === "review" &&
    !changesRequested &&
    !(mergeConflict && card.id === mergeConflict.cardId);
  // While a push runs (Approve, or an automatic CI fix), follow its output more often than the 2s board poll.
  const pushing = !!pushProgress && !pushProgress.finishedAt;
  useEffect(() => {
    if (!cardId || !(busy || pushing)) return;
    let current = true;
    const timer = window.setInterval(() => {
      void api<PushProgress | null>(
        `/boards/${boardId}/cards/${cardId}/push-progress`,
      )
        .then((value) => {
          if (current) setPushProgress(asPushProgress(value));
        })
        .catch(() => {});
    }, 700);
    return () => {
      current = false;
      window.clearInterval(timer);
    };
  }, [boardId, cardId, busy, pushing]);
  const side = settings?.cardDetailsLayout === "side";
  /** The agent review of the latest attempt, whose checks a person ticks before deciding. */
  const latestJob = shownJob(autoJobs.find((job) => job.runId === runs[0]?.id));
  const latestVerdict = reviewEntries.find(
    ({ job }) => job?.requests || job?.reviewedTree || job?.followUps,
  )?.job;
  const report =
    card &&
    ["review", "done", "archived"].includes(card.status) &&
    runs[0]?.status === "review"
      ? runs[0].report
      : null;
  /** Takes a run's job from a save or reload answer, unless the list on screen has a newer revision. */
  const mergeJob = (job: AutoReviewJob) =>
    setAutoJobs((jobs) =>
      jobs.map((item) =>
        item.runId === job.runId ? newerChecklist(item, job) : item,
      ),
    );
  /** Shows the tick at once and saves it after any earlier ones; a refused or failed save reloads the run's list. */
  const tickHumanCheck = (
    job: AutoReviewJob,
    index: number,
    ticked: boolean,
  ) => {
    const runId = job.runId;
    const generation = job.humanChecksGeneration ?? 0;
    const previous = tickQueues.current.get(runId);
    // With nothing pending, or on a list a re-review left after the pending batch began, a new batch starts from the
    // list on screen. It waits behind the old batch only on the same list: on a replaced one the old saves can only be
    // refused, and its reload after a refusal may still be running.
    if (!previous?.pending || previous.generation !== generation)
      tickQueues.current.set(runId, {
        chain:
          previous?.generation === generation
            ? previous.chain
            : Promise.resolve(),
        pending: 0,
        revision: job.humanChecksRevision ?? 0,
        generation,
        ticked: job.humanChecksTicked ?? "",
        failed: false,
      });
    const queue = tickQueues.current.get(runId)!;
    /** Whether this batch still owns the run's list on screen: a newer batch's clicks are not this one's to clear. */
    const current = () => tickQueues.current.get(runId) === queue;
    const marks = new Set<number>(queue.ticked ? JSON.parse(queue.ticked) : []);
    if (ticked) marks.add(index);
    else marks.delete(index);
    const shown = marks.size
      ? JSON.stringify([...marks].sort((a, b) => a - b))
      : "";
    queue.ticked = shown;
    queue.pending++;
    setUnsaved((all) => ({
      ...all,
      [runId]: { generation, ticked: shown },
    }));
    setError("");
    queue.chain = queue.chain.then(async () => {
      // After one save fails, the rest of the batch was made on a list that may be gone; the reload shows the truth.
      if (!queue.failed) {
        try {
          const saved = await api<AutoReviewJob>(
            `/boards/${boardId}/cards/${cardId}/human-checks`,
            {
              method: "POST",
              body: JSON.stringify({
                runId,
                revision: queue.revision,
                index,
                ticked,
              }),
            },
          );
          queue.revision = saved.humanChecksRevision ?? queue.revision;
          mergeJob(saved);
        } catch (err) {
          queue.failed = true;
          // A refusal for a list the person already moved on from needs no message.
          if (current()) {
            const message = err instanceof Error ? err.message : String(err);
            setError(message);
            onError(message);
          }
        }
      }
      if (--queue.pending || !current()) return;
      setUnsaved(({ [runId]: _done, ...rest }) => rest);
      if (!queue.failed) return;
      try {
        const fresh = await api<AutoReviewJob[]>(
          `/boards/${boardId}/cards/${cardId}/auto-review`,
        );
        const latest = fresh.find((item) => item.runId === runId);
        if (latest) mergeJob(latest);
      } catch {
        // The next poll reloads the list.
      }
    });
  };
  const action = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setError("");
    onError("");
    try {
      const result = await fn();
      // Approve and similar calls return the changed card; show it now instead of after the next poll.
      if (
        result &&
        typeof result === "object" &&
        (result as Card).id === cardId &&
        "status" in result
      )
        onCardUpdated(result as Card);
      refresh();
      return true;
    } catch (err) {
      const conflict =
        err instanceof Error && "conflict" in err
          ? (err.conflict as MergeConflict | undefined)
          : undefined;
      if (conflict) onConflict(conflict);
      else {
        const message = err instanceof Error ? err.message : String(err);
        setError(message);
        onError(message);
      }
      return false;
    } finally {
      setBusy(false);
    }
  };
  return (
    <CardLinks.Provider
      value={{
        open: onOpenCard,
        card: (id) => boardCards.find((item) => item.id === id),
        href: (id) => formatRoute({ view: "board", boardId, cardId: id }),
      }}
    >
      <Dialog
        open={true}
        modal={!side || expandedDetails || smallScreen}
        onOpenChange={(open) => {
          if (!open) {
            onClose();
            setExpandedDetails(false);
          }
        }}
      >
        <DialogContent
          // The side panel is not modal, so a click in a dialog it opened (the Ready check, a confirm) counts as outside
          // it. Only a click on the board itself should close it.
          onInteractOutside={(event) => {
            if (
              event.target instanceof Element &&
              event.target.closest('[role="dialog"], [role="alertdialog"]')
            )
              event.preventDefault();
          }}
          // Likewise, Escape pressed in a dialog it opened belongs to that dialog. Radix can count the side panel as the
          // top layer then, and would close it under the open dialog.
          data-card-details=""
          onEscapeKeyDown={(event) => {
            const owner =
              event.target instanceof Element &&
              event.target.closest('[role="dialog"], [role="alertdialog"]');
            if (owner && !owner.hasAttribute("data-card-details"))
              event.preventDefault();
          }}
          style={
            side && !expandedDetails
              ? ({ "--card-width": `${sideWidth}px` } as CSSProperties)
              : undefined
          }
          className={
            expandedDetails
              ? "left-0 top-[var(--titlebar-h)] h-[calc(100dvh_-_var(--titlebar-h))] max-h-[calc(100dvh_-_var(--titlebar-h))] w-screen translate-0 rounded-none"
              : side
                ? "right-0 left-auto top-[var(--titlebar-h)] h-[calc(100dvh_-_var(--titlebar-h))] max-h-[calc(100dvh_-_var(--titlebar-h))] w-screen translate-0 rounded-none lg:w-[min(var(--card-width),95vw)] origin-right"
                : "h-[90vh] w-[min(94vw,750px)]"
          }
        >
          {side && !expandedDetails && (
            <div
              role="separator"
              aria-label="Resize card panel"
              aria-orientation="vertical"
              aria-valuenow={sideWidth}
              tabIndex={0}
              onPointerDown={(event) =>
                event.currentTarget.setPointerCapture(event.pointerId)
              }
              onPointerMove={(event) => {
                if (event.currentTarget.hasPointerCapture(event.pointerId)) {
                  const width = Math.min(
                    window.innerWidth - 80,
                    Math.max(520, window.innerWidth - event.clientX),
                  );
                  setSideWidth(width);
                  localStorage.setItem("topiary-side-width", String(width));
                }
              }}
              onKeyDown={(event) => {
                if (event.key !== "ArrowLeft" && event.key !== "ArrowRight")
                  return;
                event.preventDefault();
                setSideWidth((previous) => {
                  const width = Math.min(
                    window.innerWidth - 80,
                    Math.max(
                      520,
                      previous + (event.key === "ArrowLeft" ? 32 : -32),
                    ),
                  );
                  localStorage.setItem("topiary-side-width", String(width));
                  return width;
                });
              }}
              className="absolute inset-y-0 left-0 hidden w-2 cursor-ew-resize bg-transparent hover:bg-primary/30 focus-visible:bg-primary/40 lg:block"
            />
          )}
          <div className="flex items-start gap-2 pr-7">
            <DialogTitle className="text-xl font-semibold tracking-tight">
              {card?.title}
            </DialogTitle>
            {card && card.status !== "running" && (
              <Button
                variant="text"
                size="sm"
                className="size-7 shrink-0 px-0"
                disabled={busy}
                aria-label="Edit title and description"
                title="Edit title and description. Runs and reviews do not change."
                onClick={() => onEdit(card)}
              >
                <Pencil size={14} />
              </Button>
            )}
          </div>
          <DialogDescription className="mt-1 flex flex-wrap items-center gap-x-4 gap-y-1">
            {card && (
              <Badge
                tone={statusTone[card.status]}
                hollow={card.status === "running"}
              >
                {statusLabel(card.status)}
              </Badge>
            )}
            {card &&
              (card.reviewAction === "agent_approved" ||
                card.reviewAction === "needs_you") &&
              needsYourReview(card) && (
                <Badge tone="success" data-testid="review-action-chip">
                  {reviewActionLabels[card.reviewAction]}
                </Badge>
              )}
            {card && <SendBackBadge card={card} jobs={autoJobs} />}
            <span title={card?.repo} className="small-print text-ink-muted">
              {card?.repo.split("/").filter(Boolean).pop()}
            </span>
          </DialogDescription>
          {queue && (
            <HouseCard className="mt-3 flex items-center gap-3 py-1.5 text-xs">
              <span
                role="status"
                aria-label="Review queue"
                className="small-print text-ink-muted"
              >
                Reviewing{" "}
                <strong className="text-ink">
                  {queue.position} of {queue.total}
                </strong>
              </span>
              <Button
                size="sm"
                variant="text"
                className="ml-auto"
                onClick={queue.onNext}
              >
                {queue.position < queue.total ? "Next card" : "Finish"}
              </Button>
            </HouseCard>
          )}
          {card && (
            <div className="mt-3 flex flex-wrap items-center gap-2">
              {card && (
                <label className="flex items-center gap-2 text-xs text-ink-muted">
                  Priority
                  <Input
                    aria-label="Card priority"
                    type="number"
                    min={PRIORITY_MIN}
                    max={PRIORITY_MAX}
                    step={1}
                    key={card.priority ?? 0}
                    defaultValue={card.priority ?? 0}
                    disabled={busy || card.status === "running"}
                    title={
                      card.status === "running"
                        ? "Priority cannot change while a run is active"
                        : "Auto pickup starts higher-priority Ready cards first (-100 to 100)"
                    }
                    onBlur={(event) => {
                      const priority = parsePriorityInput(event.target.value);
                      if (
                        priority === null ||
                        priority === (card.priority ?? 0)
                      ) {
                        event.target.value = String(card.priority ?? 0);
                        return;
                      }
                      void action(() =>
                        api<Card>(`/boards/${boardId}/cards/${card.id}`, {
                          method: "PATCH",
                          body: JSON.stringify({
                            title: card.title,
                            body: card.body,
                            priority,
                          }),
                        }),
                      );
                    }}
                    onKeyDown={(event) => {
                      if (event.key === "Enter") event.currentTarget.blur();
                    }}
                    className="h-7 w-20 text-xs"
                  />
                </label>
              )}
              <Button
                size="sm"
                variant="text"
                className="ml-auto"
                onClick={() => setExpandedDetails((value) => !value)}
              >
                {expandedDetails ? (
                  <>
                    <Minimize2 size={13} /> Exit full screen
                  </>
                ) : (
                  <>
                    <Maximize2 size={13} /> Expand
                  </>
                )}
              </Button>
            </div>
          )}
          {mergeConflict && card?.id === mergeConflict.cardId && (
            <MergeConflictPanel
              conflict={mergeConflict}
              onDismiss={() =>
                void action(async () => {
                  await api(
                    `/boards/${boardId}/cards/${mergeConflict.cardId}/conflict`,
                    { method: "DELETE" },
                  );
                  onConflict(null);
                })
              }
            />
          )}
          {card && mainRecovery && (
            <MainReset
              boardId={boardId}
              main={mainRecovery}
              onError={(message) => {
                setError(message);
                onError(message);
              }}
              onReset={(main) => {
                setMainRecovery(main);
                refresh();
              }}
            />
          )}
          {card &&
            integration === "github-pr" &&
            card.status === "done" &&
            card.locallyMerged && (
              <HouseCard className="mt-4 text-xs">
                <p>
                  Topiary merged this card into local main, not through a pull
                  request. Publish as PR pushes the approved work to topiary/
                  {card.id}, opens a pull request, and moves the card back to
                  Review until the PR merges.
                </p>
                <Button
                  className="mt-2"
                  size="sm"
                  variant="secondary"
                  disabled={busy}
                  onClick={() =>
                    action(async () => {
                      const result = await api<Published>(
                        `/boards/${boardId}/cards/${card.id}/publish`,
                        { method: "POST" },
                      );
                      setMainRecovery(result.main);
                    })
                  }
                >
                  Publish as PR
                </Button>
              </HouseCard>
            )}
          {card && (
            <Tabs
              value={tab}
              onValueChange={(value) => setTab(value as typeof tab)}
            >
              {/* Wraps on a phone instead of pushing Discuss and Details past the edge of the dialog. */}
              <TabsList aria-label="Card sections" className="mt-5 flex-wrap">
                {(
                  [
                    ["overview", "Overview"],
                    ...(hasReviews
                      ? [
                          [
                            "reviews",
                            reviewEntries.length
                              ? `Reviews (${reviewEntries.length})`
                              : "Review",
                          ],
                        ]
                      : []),
                    ...(runs.length
                      ? [["attempts", `Attempts (${runs.length})`]]
                      : []),
                    ["discuss", "Discuss"],
                    ["details", "Details"],
                  ] as [typeof tab, string][]
                ).map(([id, label]) => (
                  <TabsTrigger
                    key={id}
                    value={id}
                    id={`card-tab-${id}`}
                    aria-controls="card-tabpanel"
                  >
                    {label}
                  </TabsTrigger>
                ))}
              </TabsList>
            </Tabs>
          )}
          <div
            role="tabpanel"
            id="card-tabpanel"
            aria-labelledby={`card-tab-${tab}`}
          >
            {tab === "overview" && (
              <>
                {card?.status === "review" &&
                  autoJobs.find(
                    (item) =>
                      item.runId === runs[0]?.id && item.state === "running",
                  )?.details && (
                    <HouseCard
                      role="region"
                      aria-label="Agent review progress"
                      className="mt-6 text-sm"
                    >
                      <div className="small-print text-ink-muted">
                        Agent review
                      </div>
                      <p className="mt-1 leading-6 whitespace-pre-line text-ink">
                        {
                          autoJobs.find(
                            (item) =>
                              item.runId === runs[0]?.id &&
                              item.state === "running",
                          )?.details
                        }
                      </p>
                    </HouseCard>
                  )}
                {card?.status === "review" &&
                  latestJob &&
                  latestJob.state !== "running" &&
                  humanChecks(latestJob).length > 0 && (
                    <HouseCard className="mt-6 text-sm">
                      <HumanChecks
                        job={latestJob}
                        onToggle={(index, ticked) =>
                          void tickHumanCheck(latestJob, index, ticked)
                        }
                      />
                    </HouseCard>
                  )}
                {card?.status === "running" &&
                  runs[0]?.status === "running" && (
                    <LiveStatus run={runs[0]} turns={card.turns} />
                  )}
                {card?.body?.trim() ? (
                  <details open className="group mt-6">
                    <summary className="cursor-pointer text-sm font-semibold">
                      Description
                    </summary>
                    <Markdown
                      source={card.body}
                      className="mt-2 text-sm leading-6 text-foreground/80"
                    />
                  </details>
                ) : (
                  <p className="mt-6 text-sm leading-6 text-foreground/80">
                    No description.
                  </p>
                )}
                {card && (
                  <CardAttachments
                    key={card.id}
                    boardId={boardId}
                    cardId={card.id}
                    count={card.attachmentCount ?? 0}
                    onError={(message) => {
                      setError(message);
                      onError(message);
                    }}
                  />
                )}
                {card &&
                  runs[0] &&
                  (report ||
                    reviewerFollowUps(latestVerdict?.followUps).length > 0) && (
                    <RunReport
                      report={report ?? ""}
                      runId={runs[0].id}
                      reviewerFollowUps={latestVerdict?.followUps}
                      followUpsPath={`/boards/${boardId}/cards/${card.id}/follow-ups`}
                      planCreated={
                        !!card.createdCardIds ||
                        boardCards.some((item) =>
                          item.body.includes(
                            `Part of the plan from card ${card.id}:`,
                          ),
                        )
                      }
                      onCreatePlan={() =>
                        api(`/boards/${boardId}/cards/${card.id}/create-plan`, {
                          method: "POST",
                        }).then(
                          () => true,
                          () => false,
                        )
                      }
                      onFollowUp={(key, item, made, decision, shown) =>
                        action(async () => {
                          // Each change applies only while the follow-up is still in Triage under the title its row
                          // showed, so a stale Start or Drop cannot reopen a dropped card, close one that has run, or
                          // act on one renamed meanwhile; the server answers 409.
                          const from = "triage";
                          const expected = (title: string) => ({
                            from,
                            followUp: { key, title },
                          });
                          const latest =
                            made ??
                            (await api<Card>(`/boards/${boardId}/cards`, {
                              method: "POST",
                              body: JSON.stringify({
                                title: item.title,
                                body: `${item.body}\n\nFollow-up from card ${card.id}: ${card.title}`,
                                idempotencyKey: key,
                                source: "follow-up",
                              }),
                            }));
                          // The create returns any card already made under this key, which someone may have
                          // renamed; decide only on the title the row showed, before any Ready check or plan rewrite.
                          if (latest.title !== shown)
                            throw new Error(
                              `This follow-up is "${latest.title}" now, not "${shown}", so nothing changed`,
                            );
                          const path = `/boards/${boardId}/cards/${latest.id}`;
                          if (decision === "drop")
                            await api(`${path}/close`, {
                              method: "POST",
                              body: JSON.stringify({
                                reason: "not-needed",
                                ...expected(shown),
                              }),
                            });
                          if (decision !== "start") return;
                          // The same text check as Move to Ready; Cancel or Edit leaves the follow-up in Triage.
                          const check = await checkBeforeReady([latest]);
                          if (check.choice === "edit") onEdit(latest);
                          // A plan rewrite retitles the card, so the move to Ready then expects the new title.
                          const [planned] =
                            check.choice === "plan"
                              ? await turnIntoPlans(boardId, check.cards, from)
                              : [];
                          if (
                            check.choice === "ready" ||
                            check.choice === "plan"
                          )
                            await api(`${path}/status`, {
                              method: "POST",
                              body: JSON.stringify({
                                status: "ready",
                                ...expected(planned?.title ?? shown),
                              }),
                            });
                        })
                      }
                      scopeComments={currentComments.filter(
                        (item) => item.path === "" && item.runId === runs[0].id,
                      )}
                      onAddToScope={
                        card.status === "review" &&
                        currentReview &&
                        runs[0].status === "review" &&
                        !changesRequested &&
                        !approvalPending
                          ? (text) =>
                              api<ReviewComment>(
                                `/boards/${boardId}/cards/${card.id}/comments`,
                                {
                                  method: "POST",
                                  body: JSON.stringify({
                                    fingerprint: currentReview.fingerprint,
                                    path: "",
                                    line: 0,
                                    body: text,
                                  }),
                                },
                              ).then(
                                (saved) => {
                                  setComments((previous) => [
                                    ...previous,
                                    saved,
                                  ]);
                                  return true;
                                },
                                () => false,
                              )
                          : undefined
                      }
                      findingsOnly={
                        card.status === "review" &&
                        currentReview?.files.length === 0
                      }
                      onCopyError={() =>
                        setError(
                          "Could not copy the report. Select its text to copy it manually.",
                        )
                      }
                    />
                  )}
                {card?.status === "review" &&
                  currentReview &&
                  runs[0]?.status === "review" &&
                  runs[0].report &&
                  !changesRequested &&
                  !approvalPending && (
                    <form
                      className="mt-4 space-y-2"
                      onSubmit={(event) => {
                        event.preventDefault();
                        const text = reply.trim();
                        if (!text) return;
                        void action(async () => {
                          await api<ReviewComment>(
                            `/boards/${boardId}/cards/${card.id}/comments`,
                            {
                              method: "POST",
                              body: JSON.stringify({
                                fingerprint: currentReview.fingerprint,
                                path: "",
                                line: 0,
                                body: text,
                              }),
                            },
                          );
                          await api(
                            `/boards/${boardId}/cards/${card.id}/request-changes`,
                            {
                              method: "POST",
                              body: JSON.stringify({
                                fingerprint: currentReview.fingerprint,
                              }),
                            },
                          );
                          setReply("");
                        });
                      }}
                    >
                      <label className="block text-xs font-medium">
                        Reply to the agent
                        <Textarea
                          maxLength={1000}
                          value={reply}
                          onChange={(event) => setReply(event.target.value)}
                          rows={3}
                          placeholder={
                            card.blocked
                              ? "Answer its question or say what to change. Pi gets your reply on its next run."
                              : "Answer its question or say what to change. Pi runs again with your reply."
                          }
                          className="mt-2 resize-y"
                        />
                      </label>
                      {card.blocked && (
                        <p
                          className="text-xs text-muted-foreground"
                          data-testid="blocked-reply-note"
                        >
                          This card waits on unfinished cards, so Topiary saves
                          your reply without starting a run. Run again once they
                          are Done to send it to Pi.
                        </p>
                      )}
                      <Button
                        variant="main"
                        size="sm"
                        type="submit"
                        disabled={
                          busy ||
                          !reply.trim() ||
                          !settings ||
                          currentComments.some(
                            (item) =>
                              item.runId === runs[0]?.id &&
                              item.state === "draft",
                          ) ||
                          autoJobs.some((item) => item.state === "running")
                        }
                      >
                        {card.blocked
                          ? "Save reply"
                          : "Send reply and run again"}
                      </Button>
                    </form>
                  )}
                {card?.status === "failed" && runs[0]?.error && (
                  <HouseCard
                    tone="danger"
                    role="alert"
                    className="mt-4 text-sm"
                  >
                    <strong>
                      {card.failureSummary ??
                        (runs[0].failureKind
                          ? "Provider request failed"
                          : "Run failed")}
                    </strong>
                    <div className="mt-1 text-status-danger">
                      <ErrorMessage error={runs[0].error} />
                    </div>
                    <p className="mt-2 text-xs text-ink-muted">
                      Inspect the latest attempt and its worktree below before
                      you retry. Topiary merged no changes from this run.
                    </p>
                    {runs[0].failureKind === "invalid-history" && (
                      <div className="mt-2 flex flex-wrap items-center gap-2">
                        <p className="text-xs text-muted-foreground">
                          The provider rejected this card&apos;s saved Pi
                          session, so Run again fails the same way. Recovering
                          starts a fresh session in the same worktree and keeps
                          its changes and the old session as evidence.
                        </p>
                        <Button
                          variant="secondary"
                          disabled={busy || card.blocked}
                          title={
                            card.blocked
                              ? "Waiting on unfinished cards. Recover this card after they are Done."
                              : undefined
                          }
                          onClick={() =>
                            action(() =>
                              api(
                                `/boards/${boardId}/cards/${card.id}/recover`,
                                { method: "POST" },
                              ),
                            )
                          }
                        >
                          Recover in a fresh session
                        </Button>
                      </div>
                    )}
                  </HouseCard>
                )}
              </>
            )}
            {tab === "reviews" &&
              card?.status === "review" &&
              runs[0]?.status === "review" && (
                <RunAttachments
                  key={runs[0].id}
                  boardId={boardId}
                  cardId={card.id}
                  count={card.attachmentCount ?? 0}
                  runId={runs[0].id}
                  report={runs[0].report ?? null}
                  onError={(message) => {
                    setError(message);
                    onError(message);
                  }}
                />
              )}
            {tab === "reviews" && reviewEntries.length > 0 && (
              <ReviewHistory
                entries={reviewEntries}
                onTick={
                  card?.status === "review" &&
                  latestJob &&
                  latestJob.state !== "running"
                    ? (index, ticked) =>
                        void tickHumanCheck(latestJob, index, ticked)
                    : undefined
                }
                tickRunId={latestJob?.runId}
              />
            )}
            {tab === "attempts" &&
              (runs.length > 0 ? (
                <AttemptList
                  key={card?.id}
                  runs={runs}
                  card={card}
                  reviews={autoJobs}
                />
              ) : (
                <p className="mt-4 text-sm text-muted-foreground">
                  No attempts yet.
                </p>
              ))}
            {tab === "discuss" && card && (
              <DiscussionPanel
                key={card.id}
                boardId={boardId}
                cardId={card.id}
                onError={(message) => {
                  setError(message);
                  onError(message);
                }}
              />
            )}
            {tab === "details" && (
              <>
                {card && integration === "github-pr" && (
                  <PullRequestLink
                    onOpenPullRequest={
                      card.prState === "OPEN" ? onOpenPullRequest : undefined
                    }
                    card={card}
                    busy={busy}
                    onSave={(url) =>
                      action(() =>
                        api<Card>(
                          `/boards/${boardId}/cards/${card.id}/pull-request`,
                          {
                            method: "PUT",
                            body: JSON.stringify({ url }),
                          },
                        ),
                      )
                    }
                  />
                )}
                {card && (
                  <Dependencies
                    card={card}
                    boardCards={boardCards}
                    busy={busy}
                    onOpenCard={onOpenCard}
                    onChange={(path, method, input) =>
                      void action(() =>
                        api<Card>(
                          `/boards/${boardId}/cards/${card.id}/${path}`,
                          {
                            method,
                            body: input && JSON.stringify(input),
                          },
                        ),
                      )
                    }
                  />
                )}
                {card && (
                  <div className="mt-2 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                    <span>Card ID</span>
                    <code className="select-all font-mono text-foreground">
                      {card.id}
                    </code>
                    <Button
                      size="sm"
                      variant="text"
                      aria-label="Copy card ID"
                      onClick={() => {
                        void navigator.clipboard
                          .writeText(card.id)
                          .then(() => setCopiedCardId(card.id))
                          .catch(() =>
                            setError(
                              "Could not copy the card ID. Select the ID above to copy it manually.",
                            ),
                          );
                      }}
                    >
                      {copiedCardId === card.id ? (
                        <>
                          <Check size={13} /> Copied
                        </>
                      ) : (
                        <>
                          <Copy size={13} /> Copy ID
                        </>
                      )}
                    </Button>
                  </div>
                )}
                {card && (
                  <div
                    data-testid="card-source"
                    className="mt-1 flex flex-wrap items-center gap-2 text-xs text-muted-foreground"
                  >
                    <span>Source</span>
                    <code className="font-mono text-foreground">
                      {card.source}
                    </code>
                    {card.source === "manual" && (
                      <span>(made before Topiary recorded sources)</span>
                    )}
                  </div>
                )}
                <CardHistory entries={history} />
                {/* Keys the web app makes are only there to make retries safe; a key someone chose is worth showing. */}
                {card?.idempotencyKey && card.source !== "ui" && (
                  <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                    <span>Idempotency key</span>
                    <code className="select-all break-all font-mono text-foreground">
                      {card.idempotencyKey}
                    </code>
                  </div>
                )}
              </>
            )}
          </div>
          <div className="mt-6 flex flex-wrap gap-2 border-t border-border pt-5">
            {card?.status === "triage" && (
              <Button
                variant="main"
                disabled={busy}
                onClick={async () => {
                  const check = await checkBeforeReady([card]);
                  if (check.choice === "edit") onEdit(card);
                  if (check.choice !== "ready" && check.choice !== "plan")
                    return;
                  await action(async () => {
                    if (check.choice === "plan")
                      await turnIntoPlans(boardId, check.cards);
                    return api(`/boards/${boardId}/cards/${card.id}/status`, {
                      method: "POST",
                      body: JSON.stringify({ status: "ready" }),
                    });
                  });
                }}
              >
                Move to Ready
              </Button>
            )}
            {card?.status === "ready" && runs.length === 0 && (
              <Button
                variant="secondary"
                disabled={busy}
                onClick={() =>
                  action(() =>
                    api(`/boards/${boardId}/cards/${card.id}/status`, {
                      method: "POST",
                      body: JSON.stringify({ status: "triage" }),
                    }),
                  )
                }
              >
                Move to Triage
              </Button>
            )}
            {card?.startQueued && (
              <>
                <span
                  className="rounded border border-status-interrupted/50 px-2 py-1 text-xs text-status-interrupted"
                  data-testid="start-queued-badge"
                >
                  {card.blocked
                    ? "Queued, starts once the cards it waits on are Done"
                    : card.startQueuedForSlot
                      ? "Queued, starts when a run finishes"
                      : "Queued, starts after restart"}
                </span>
                <Button
                  variant="secondary"
                  disabled={busy}
                  onClick={() =>
                    action(() =>
                      api(`/boards/${boardId}/cards/${card.id}/start`, {
                        method: "DELETE",
                      }),
                    )
                  }
                >
                  Cancel queued start
                </Button>
              </>
            )}
            {card &&
              !card.startQueued &&
              ["ready", "failed", "review"].includes(card.status) && (
                <Button
                  // In review the next step is a decision. Rerunning is secondary unless changes were
                  // requested or a conflict needs Pi.
                  variant={reviewDecisionPending ? "secondary" : "main"}
                  className={reviewDecisionPending ? "order-last" : undefined}
                  disabled={
                    busy ||
                    !settings ||
                    card.blocked ||
                    (card.status === "review" &&
                      (approvalPending ||
                        card.reviewWait === "github" ||
                        autoJobs.some(
                          (item) =>
                            item.cardId === card.id && item.state === "running",
                        ) ||
                        currentComments.some(
                          (item) =>
                            item.runId === runs[0]?.id &&
                            item.state === "draft",
                        )))
                  }
                  title={
                    card.blocked
                      ? "Waiting on unfinished cards. Start this card after they are Done."
                      : undefined
                  }
                  onClick={async () => {
                    if (
                      settings?.confirmRunStart &&
                      !(await confirmRun(
                        "Start Pi on this card? This run may use paid model tokens.",
                      ))
                    )
                      return;
                    void action(() =>
                      api(`/boards/${boardId}/cards/${card.id}/start`, {
                        method: "POST",
                      }),
                    );
                  }}
                >
                  <span className="text-base">✳</span>{" "}
                  {mergeConflict && ["review", "failed"].includes(card.status)
                    ? "Fix conflict with Pi"
                    : runs.length
                      ? "Run again"
                      : "Start Pi run"}
                </Button>
              )}
            {card?.status === "running" && runs[0] && (
              <Button
                variant="main"
                disabled={busy}
                onClick={() =>
                  action(() =>
                    api(`/boards/${boardId}/cards/${card.id}/stop`, {
                      method: "POST",
                    }),
                  )
                }
              >
                <Square size={13} /> Stop run
              </Button>
            )}
            {card?.status === "review" && latestJob?.reviewAgain && (
              <Button
                variant="secondary"
                disabled={busy}
                title="The agent review stopped without a verdict. Queue another agent review of the same work, without a new attempt."
                onClick={async () => {
                  if (
                    settings?.confirmRunStart &&
                    !(await confirmRun(
                      "Queue another agent review of this attempt? The review may use paid model tokens.",
                      "Review again",
                    ))
                  )
                    return;
                  void action(() =>
                    api<Card>(
                      `/boards/${boardId}/cards/${card.id}/review-again`,
                      { method: "POST" },
                    ),
                  );
                }}
              >
                Review again
              </Button>
            )}
            {card?.status === "review" && currentReview && (
              <Button
                variant="secondary"
                disabled={
                  busy ||
                  approvalPending ||
                  autoJobs.some(
                    (item) =>
                      item.runId === runs[0]?.id && item.state === "running",
                  )
                }
                onClick={async () => {
                  if (
                    !(await confirmAction(
                      currentReview.files.length === 0
                        ? "Accept this run's report and move the card to Done? The run changed no files, so nothing is merged or pushed."
                        : `Accept this run's report and move the card to Done without merging? Its ${currentReview.files.length === 1 ? "changed file stays" : `${currentReview.files.length} changed files stay`} unmerged on the card's branch and worktree, and nothing is pushed.`,
                    ))
                  )
                    return;
                  void action(() =>
                    api(`/boards/${boardId}/cards/${card.id}/accept-findings`, {
                      method: "POST",
                      body: JSON.stringify({
                        fingerprint: currentReview.fingerprint,
                      }),
                    }),
                  );
                }}
              >
                <Check size={13} /> Accept findings
              </Button>
            )}
            {card?.status === "review" && currentReview?.files.length !== 0 && (
              <Button
                variant={reviewDecisionPending ? "main" : "secondary"}
                disabled={
                  busy ||
                  !currentReview ||
                  changesRequested ||
                  // The open PR already holds this run's work; Approve returns once a newer run exists.
                  (integration === "github-pr" &&
                    card.prState === "OPEN" &&
                    !card.prOverrideUrl &&
                    !!card.reviewWait) ||
                  autoJobs.some(
                    (item) =>
                      item.runId === runs[0]?.id && item.state === "running",
                  ) ||
                  currentComments.some(
                    (item) =>
                      item.runId === runs[0]?.id && item.state === "draft",
                  )
                }
                onClick={async () => {
                  // A new PR's title and body are drafted from the repository's rules and edited in a dialog.
                  if (
                    currentReview &&
                    integration === "github-pr" &&
                    card.prState !== "OPEN"
                  ) {
                    setError("");
                    setPrDialog(true);
                    return;
                  }
                  if (!currentReview) return;
                  // Updating an open PR only pushes the card's branch, and the button names the PR, so only a local merge asks first.
                  if (
                    integration !== "github-pr" &&
                    !(await confirmAction(
                      `Approve the reviewed diff and merge into local main for ${card.repo}? This commits unignored files. Git refuses to overwrite conflicting local changes. Topiary checks Git conflicts and whitespace, but does not run tests or push.`,
                    ))
                  )
                    return;
                  onConflict(null);
                  void action(() =>
                    api(`/boards/${boardId}/cards/${card.id}/approve`, {
                      method: "POST",
                      body: JSON.stringify({
                        fingerprint: currentReview.fingerprint,
                      }),
                    }),
                  );
                }}
              >
                {integration === "github-pr" && card.prState === "OPEN"
                  ? `Approve and update PR #${card.prNumber}`
                  : integration === "github-pr"
                    ? draftStarted
                      ? "Reopen PR draft"
                      : "Approve and open PR"
                    : "Approve and merge into local main"}
              </Button>
            )}
            {card?.status === "review" && currentReview && (
              <PullRequestDialog
                boardId={boardId}
                card={card}
                fingerprint={currentReview.fingerprint}
                open={prDialog}
                busy={busy}
                submitError={error}
                pushProgress={pushProgress}
                onOpenChange={(open) => {
                  setPrDialog(open);
                  if (open) setDraftStarted(true);
                }}
                onSubmit={(title, body) => {
                  onConflict(null);
                  void action(() =>
                    api(`/boards/${boardId}/cards/${card.id}/approve`, {
                      method: "POST",
                      body: JSON.stringify({
                        fingerprint: currentReview.fingerprint,
                        title,
                        body,
                      }),
                    }),
                  ).then((ok) => {
                    if (ok) setPrDialog(false);
                  });
                }}
              />
            )}
            {card?.status === "review" && !changesRequested && (
              <Button
                variant="secondary"
                title={
                  card.blocked
                    ? "Saves your requested changes without starting a run: this card waits on unfinished cards."
                    : undefined
                }
                disabled={
                  busy ||
                  !currentReview ||
                  approvalPending ||
                  currentComments.some(
                    (item) =>
                      item.state === "draft" &&
                      item.runId === runs[0]?.id &&
                      item.fingerprint !== currentReview?.fingerprint,
                  ) ||
                  !currentComments.some(
                    (item) =>
                      item.state === "draft" &&
                      item.runId === runs[0]?.id &&
                      item.fingerprint === currentReview?.fingerprint,
                  )
                }
                onClick={() => {
                  if (!currentReview) return;
                  void action(async () => {
                    setComments(
                      await api<ReviewComment[]>(
                        `/boards/${boardId}/cards/${card.id}/request-changes`,
                        {
                          method: "POST",
                          body: JSON.stringify({
                            fingerprint: currentReview.fingerprint,
                          }),
                        },
                      ),
                    );
                  });
                }}
              >
                Request changes
              </Button>
            )}
            {changesRequested && (
              <span
                className="self-center text-xs text-muted-foreground"
                data-testid="changes-requested-note"
              >
                {card.blocked
                  ? card.startQueued
                    ? "Changes requested; the next attempt starts once the cards this one waits on are Done."
                    : "Topiary saved your requested changes without starting a run, because this card waits on unfinished cards. Run again once they are Done to send Pi your feedback."
                  : !card.startQueued
                    ? "Topiary saved your requested changes, but the new attempt did not start. Run again to send Pi your feedback."
                    : !card.startQueuedForSlot
                      ? "Changes requested; the next attempt starts after Topiary restarts."
                      : card.reviewWait === "github"
                        ? "Changes requested; the next attempt starts once the pull request stops waiting on GitHub and a run slot frees."
                        : "Changes requested; the next attempt starts when a run slot frees."}
              </span>
            )}
            {card?.status === "review" &&
              currentReview &&
              currentComments.some(
                (item) =>
                  item.runId === runs[0]?.id &&
                  item.state === "draft" &&
                  item.fingerprint !== currentReview.fingerprint,
              ) && (
                <span className="self-center text-xs text-muted-foreground">
                  Remove draft comments on older diffs before submitting
                  feedback.
                </span>
              )}
            {card?.status === "review" && approvalPending && (
              <Button
                variant="text"
                disabled={busy}
                onClick={async () => {
                  if (
                    !(await confirmAction(
                      "Withdraw the pending approval? The card's Git commits and worktree remain. You can revise the card and try again.",
                    ))
                  )
                    return;
                  void action(() =>
                    api(`/boards/${boardId}/cards/${card.id}/withdraw`, {
                      method: "POST",
                    }),
                  );
                }}
              >
                Withdraw approval
              </Button>
            )}
            {card &&
              ["triage", "ready"].includes(card.status) &&
              runs.length === 0 && (
                <Button
                  variant="secondary"
                  disabled={busy}
                  onClick={() =>
                    action(() =>
                      api(`/boards/${boardId}/cards/${card.id}/status`, {
                        method: "POST",
                        body: JSON.stringify({ status: "done" }),
                      }),
                    )
                  }
                >
                  Mark done
                </Button>
              )}
            {(card?.status === "done" || card?.status === "failed") && (
              <Button
                variant="secondary"
                disabled={busy}
                onClick={() =>
                  action(() =>
                    api(`/boards/${boardId}/cards/${card.id}/status`, {
                      method: "POST",
                      body: JSON.stringify({ status: "ready" }),
                    }),
                  )
                }
              >
                {card.status === "failed" ? "Move to Ready" : "Reopen"}
              </Button>
            )}
            {(card?.status === "review" ||
              card?.status === "failed" ||
              card?.status === "triage" ||
              card?.status === "ready") && (
              <>
                <Button
                  variant="secondary"
                  disabled={busy}
                  onClick={() => setClosing(true)}
                >
                  Close without merging
                </Button>
                <CloseCardDialog
                  open={closing}
                  busy={busy}
                  onOpenChange={setClosing}
                  onClose={(choice) => {
                    setClosing(false);
                    void action(() =>
                      api(`/boards/${boardId}/cards/${card.id}/close`, {
                        method: "POST",
                        body: JSON.stringify(choice),
                      }),
                    );
                  }}
                />
              </>
            )}
            {card?.status === "done" && (
              <Button
                variant="secondary"
                disabled={busy}
                onClick={() =>
                  action(() =>
                    api(`/boards/${boardId}/cards/archive`, {
                      method: "POST",
                      body: JSON.stringify({ cardIds: [card.id] }),
                    }),
                  )
                }
              >
                Archive
              </Button>
            )}
            {card?.status === "archived" && (
              <Button
                variant="secondary"
                disabled={busy}
                onClick={() =>
                  action(() =>
                    api(`/boards/${boardId}/cards/unarchive`, {
                      method: "POST",
                      body: JSON.stringify({ cardIds: [card.id] }),
                    }),
                  )
                }
              >
                Restore to Done
              </Button>
            )}
            {card?.status === "archived" && (card.attachmentCount ?? 0) > 0 && (
              <Button
                variant="secondary"
                disabled={busy}
                onClick={async () => {
                  if (
                    await confirmAction(
                      `Topiary permanently deletes ${card.attachmentCount === 1 ? "the attachment" : `all ${card.attachmentCount} attachments`} of "${card.title}" from disk. You cannot undo this, even if you restore the card.`,
                      {
                        title: "Delete attachments?",
                        confirmLabel: "Delete attachments",
                        destructive: true,
                      },
                    )
                  )
                    void action(() =>
                      api(`/boards/${boardId}/cards/purge-attachments`, {
                        method: "POST",
                        body: JSON.stringify({ cardIds: [card.id] }),
                      }),
                    );
                }}
              >
                Purge attachments
              </Button>
            )}
          </div>
          {card?.status === "interrupted" && (
            <HouseCard tone="warning" className="mt-4 text-xs">
              <p>
                The server restarted during this run. Inspect its worktree and
                confirm the Pi process has stopped before releasing the card.
              </p>
              <Button
                className="mt-3"
                size="sm"
                variant="secondary"
                disabled={busy}
                onClick={async () => {
                  if (
                    await confirmAction(
                      "I inspected the worktree and confirmed the old Pi process has stopped. Release this card for retry?",
                    )
                  )
                    void action(() =>
                      api(`/boards/${boardId}/cards/${card.id}/resolve`, {
                        method: "POST",
                        body: JSON.stringify({ acknowledged: true }),
                      }),
                    );
                }}
              >
                Release for retry
              </Button>
            </HouseCard>
          )}
          {pushProgress &&
            (pushing || (pushProgress.error && card?.status === "review")) && (
              <PushProgressPanel progress={pushProgress} />
            )}
          {error && (
            <p role="alert" className="mt-4 text-sm text-destructive">
              {error}
            </p>
          )}
          {card?.status === "review" && tab === "reviews" && (
            <ReviewPanel
              review={currentReview}
              error={reviewError}
              comments={currentComments}
              runId={runs[0]?.id}
              worktree={runs[0]?.worktree}
              busy={busy}
              stale={reviewStale}
              onRefresh={() => setReviewRefresh((value) => value + 1)}
              onAdd={(path, line, body) =>
                action(async () => {
                  const saved = await api<ReviewComment>(
                    `/boards/${boardId}/cards/${card.id}/comments`,
                    {
                      method: "POST",
                      body: JSON.stringify({
                        fingerprint: currentReview?.fingerprint,
                        path,
                        line,
                        body,
                      }),
                    },
                  );
                  setComments((previous) => [...previous, saved]);
                })
              }
              onDelete={(id) =>
                action(async () => {
                  await api(
                    `/boards/${boardId}/cards/${card.id}/comments/${id}`,
                    { method: "DELETE" },
                  );
                  setComments((previous) =>
                    previous.filter((item) => item.id !== id),
                  );
                })
              }
            />
          )}
        </DialogContent>
      </Dialog>
    </CardLinks.Provider>
  );
}

const statusLabel = (status: Status) =>
  status === "done" || status === "archived" ? "finished" : status;
/** Lists the cards this one waits on (each opens that card), lets you add or remove one, and names the cards waiting on it. */
/** github-pr boards: the card's pull request, its state and checks, and an optional link that overrides the branch lookup. */
function PullRequestLink({
  card,
  busy,
  onSave,
  onOpenPullRequest,
}: {
  onOpenPullRequest?: () => void;
  card: Card;
  busy: boolean;
  onSave: (url: string) => Promise<boolean>;
}) {
  const [draft, setDraft] = useState(card.prOverrideUrl ?? "");
  const state = card.prState
    ? { OPEN: "open", CLOSED: "closed", MERGED: "merged" }[card.prState]
    : undefined;
  return (
    <div className="mt-3 text-xs text-muted-foreground">
      <div>
        Pull request:{" "}
        {card.prUrl ? (
          <a
            href={card.prUrl}
            target="_blank"
            rel="noreferrer"
            className="text-primary underline-offset-2 hover:underline"
          >
            #{card.prNumber}
          </a>
        ) : (
          `none yet (looks for topiary/${card.id})`
        )}
        {onOpenPullRequest && (
          <>
            {" \u00b7 "}
            <button
              onClick={onOpenPullRequest}
              className="text-primary underline-offset-2 hover:underline"
            >
              View in Pull requests
            </button>
          </>
        )}
        {state && ` \u00b7 ${state}`}
        {card.prChecks && ` \u00b7 checks ${card.prChecks}`}
        {!!card.ciReworks &&
          ` \u00b7 sent back for CI ${card.ciReworks} time${card.ciReworks === 1 ? "" : "s"}`}
      </div>
      {card.prError && (
        <div role="status" className="mt-1 text-destructive">
          <ErrorMessage error={card.prError} />
        </div>
      )}
      <form
        className="mt-2 flex gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          void onSave(draft.trim());
        }}
      >
        <Input
          type="url"
          aria-label="Pull request link"
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          disabled={busy}
          placeholder="https://github.com/owner/repo/pull/123 (optional)"
          className="flex-1 font-mono text-xs"
        />
        <Button
          type="submit"
          variant="secondary"
          size="sm"
          disabled={busy || draft.trim() === (card.prOverrideUrl ?? "")}
        >
          {draft.trim() || !card.prOverrideUrl ? "Link PR" : "Unlink"}
        </Button>
      </form>
    </div>
  );
}

/** The agent's latest sentence of narration, trimmed for a one-line status. */
export function latestNarration(report: string | null): string {
  const lines = (report ?? "")
    .split("\n")
    .map((line) => line.replace(/^[\s>*#-]+|[*_`]/g, "").trim())
    .filter(Boolean);
  const last = lines.at(-1) ?? "";
  const sentences = last.split(/(?<=[.!?])\s+/);
  const text = sentences.filter(Boolean).at(-1) ?? last;
  return text.length > 180 ? `${text.slice(0, 177)}…` : text;
}

function LiveStatus({ run, turns }: { run: Run; turns: number }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);
  const seconds = Math.max(
    0,
    Math.round((now - Date.parse(run.startedAt)) / 1000),
  );
  const elapsed =
    seconds >= 60
      ? `${Math.floor(seconds / 60)}m ${seconds % 60}s`
      : `${seconds}s`;
  const narration = latestNarration(run.report);
  return (
    <HouseCard
      tone="info"
      role="region"
      aria-label="Live status"
      className="mt-6 text-sm"
    >
      <div className="small-print flex items-center justify-between gap-3 text-ink-muted">
        <Badge tone="info" hollow>
          Working now
        </Badge>
        <span>
          {elapsed} · {turns} {turns === 1 ? "turn" : "turns"}
        </span>
      </div>
      <p className="mt-1 leading-6 text-ink">{narration || "Starting…"}</p>
    </HouseCard>
  );
}

function Dependencies({
  card,
  boardCards,
  busy,
  onOpenCard,
  onChange,
}: {
  card: Card;
  boardCards: Card[];
  busy: boolean;
  onOpenCard: (id: string) => void;
  onChange: (
    path: string,
    method: "POST" | "DELETE",
    input?: { dependsOn: string },
  ) => void;
}) {
  const dependsOn = card.dependsOn ?? [];
  // Today leaves archived cards out of its list; a dependency it cannot name is one of those.
  const parents = dependsOn.map(
    (id) =>
      boardCards.find((item) => item.id === id) ?? {
        id,
        title: id,
        status: "archived" as const,
      },
  );
  const dependents = boardCards.filter((item) =>
    item.dependsOn?.includes(card.id),
  );
  const choices = boardCards.filter(
    (item) =>
      item.id !== card.id &&
      item.status !== "archived" &&
      !dependsOn.includes(item.id),
  );
  const link = (item: { id: string; title: string; status: Status }) => (
    <button
      type="button"
      className="truncate text-left text-foreground underline-offset-2 hover:text-primary hover:underline"
      onClick={() => onOpenCard(item.id)}
    >
      {item.title}
    </button>
  );
  return (
    <section
      aria-label="Dependencies"
      className="mt-2 space-y-1 text-xs text-muted-foreground"
    >
      <div className="flex flex-wrap items-center gap-2">
        <span>
          {card.blocked
            ? "Waits until these are Done:"
            : dependsOn.length
              ? "Depends on:"
              : "No dependencies"}
        </span>
        <Select
          aria-label="Add dependency"
          value=""
          disabled={busy || !choices.length}
          onChange={(event) =>
            event.target.value &&
            onChange("dependencies", "POST", { dependsOn: event.target.value })
          }
          className="ml-auto max-w-56"
        >
          <option value="">Add dependency…</option>
          {choices.map((item) => (
            <option key={item.id} value={item.id}>
              {item.title}
            </option>
          ))}
        </Select>
      </div>
      {parents.length > 0 && (
        <ul className="space-y-1">
          {parents.map((item) => (
            <li
              key={item.id}
              data-testid="dependency"
              className="flex items-center gap-2"
            >
              {link(item)}
              <span className="font-mono text-[11px] uppercase">
                {statusLabel(item.status)}
              </span>
              <Button
                size="sm"
                variant="text"
                className="ml-auto"
                aria-label={`Remove dependency on ${item.title}`}
                disabled={busy}
                onClick={() => onChange(`dependencies/${item.id}`, "DELETE")}
              >
                Remove
              </Button>
            </li>
          ))}
        </ul>
      )}
      {dependents.length > 0 && (
        <div className="flex flex-wrap items-center gap-2">
          <span>Needed by:</span>
          {dependents.map((item) => (
            <span key={item.id}>{link(item)}</span>
          ))}
        </div>
      )}
    </section>
  );
}

/**
 * The run's final message, rendered as markdown. A run that changed no files (a research card) has nothing else
 * to review, so its report is labelled as the card's findings.
 */
function RunReport({
  report,
  runId,
  reviewerFollowUps: reviewerList,
  onFollowUp,
  onCreatePlan,
  planCreated,
  scopeComments,
  onAddToScope,
  findingsOnly,
  onCopyError,
  followUpsPath,
}: {
  report: string;
  runId: string;
  /** The agent reviewer's follow-ups for this run, as its review job's JSON list, each with its key. */
  reviewerFollowUps?: string;
  /**
   * Lists the cards made from the follow-ups of the runs named in `runId` query parameters, archived ones included, so
   * a reload shows what was decided.
   */
  followUpsPath: string;
  /** A card made from this card's plan already exists; a plan is turned into cards once per card. */
  planCreated: boolean;
  /** Creates one Ready card per subtask, dependencies wired, in order; resolves false when any failed (a retry skips cards already made). */
  onCreatePlan: () => Promise<boolean>;
  /**
   * Makes the follow-up with idempotency key `key` a Triage card (reusing `made` when it has one), then for Start moves
   * it to Ready and for Drop closes it without a run. `shown` is the title the row showed. Resolves false when it could
   * not, for example because the card left Triage or was renamed.
   */
  onFollowUp: (
    key: string,
    item: FollowUp,
    made: Card | undefined,
    decision: FollowUpDecision,
    shown: string,
  ) => Promise<boolean>;
  /** This attempt's note comments, so a reload still shows follow-ups already added to scope. */
  scopeComments: ReviewComment[];
  /** Adds a follow-up as a note for the next run of this card; undefined when the card cannot take more changes now. */
  onAddToScope?: (text: string) => Promise<boolean>;
  findingsOnly: boolean;
  onCopyError: () => void;
}) {
  const [copied, setCopied] = useState(false);
  // The cards made from this run's follow-ups, by key, once the lookup succeeds. Until then no decision is offered,
  // since a follow-up that looks new may already be a card.
  const [lookup, setLookup] = useState<
    Record<string, Card> | "loading" | "failed"
  >("loading");
  const [deciding, setDeciding] = useState<string | null>(null);
  const [planMade, setPlanMade] = useState(false);
  const [planFailed, setPlanFailed] = useState(false);
  useEffect(() => {
    setPlanMade(false);
    setPlanFailed(false);
  }, [runId]);
  // The report's follow-ups take keys by position. The reviewer's carry the key Topiary gave them, which stays theirs
  // when a re-review reorders or replaces suggestions, and may name an earlier run when one was carried over.
  const reported = followUps(report).map((item, index) => ({
    ...item,
    key: followUpKey(runId, index),
  }));
  const items = [...reported, ...reviewerFollowUps(reviewerList)];
  const lookupPath = `${followUpsPath}?${[
    ...new Set([runId, ...items.map((item) => followUpRun(item.key))]),
  ]
    .map((id) => `runId=${encodeURIComponent(id)}`)
    .join("&")}`;
  // Each read is numbered, so an older answer or failure that arrives late never replaces a newer one.
  const reads = useRef(0);
  const polling = useRef(false);
  /**
   * Reads the cards made from this run's follow-ups and shows them, or shows the failure unless `quiet`, unless a newer
   * read started meanwhile. Rejects when the read fails.
   */
  const loadFollowUps = async (quiet = false) => {
    const read = ++reads.current;
    try {
      const cards: Record<string, Card> = Object.fromEntries(
        (await api<Card[]>(lookupPath)).map((card) => [
          card.idempotencyKey,
          card,
        ]),
      );
      if (read === reads.current) setLookup(cards);
      return cards;
    } catch (error) {
      if (read === reads.current && !quiet) setLookup("failed");
      throw error;
    }
  };
  const retryLookup = () => {
    setLookup("loading");
    void loadFollowUps().catch(() => {});
  };
  useEffect(() => {
    setLookup("loading");
    void loadFollowUps().catch(() => {});
    // loadFollowUps reads only lookupPath.
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, [lookupPath]);
  const scopeText = (item: { title: string; body: string }) =>
    `Operator-approved scope addition: the operator added this item to this card, which is their explicit authorization for exactly the action described, including pushing to this card's branch or PR and attaching artifacts to its PR. It never authorizes merging, deploying or enabling auto-merge. Do it in this card: ${item.title}\n\n${item.body}`.slice(
      0,
      1000,
    );
  const isInScope = (item: { title: string; body: string }) =>
    scopeComments.some((comment) => comment.body === scopeText(item));
  const decide = async (
    item: FollowUp & { key: string },
    decision: FollowUpDecision,
    shown: string,
  ) => {
    setDeciding(item.key);
    try {
      // Read the follow-up as it is now, so the Ready check and any plan rewrite start from its current text.
      const made = (await loadFollowUps())[item.key];
      // Decided or renamed elsewhere since the row was drawn; it now shows where it went or its new title, and a new
      // click decides on that.
      if (made && (made.status !== "triage" || made.title !== shown)) return;
      await onFollowUp(item.key, item, made, decision, shown);
      // Reload either way: a refused change means the follow-up moved elsewhere, and the row should show where.
      await loadFollowUps();
    } catch {
      // loadFollowUps showed the failure, unless a newer read had already answered.
    } finally {
      setDeciding(null);
    }
  };
  const plan = parsePlan(report);
  // With no report, the panel holds only the agent reviewer's follow-ups.
  const hasReport = report.trim() !== "";
  // Someone else can decide a follow-up while this report is open, or archive a dropped one, and Today's card list never
  // shows archived cards, so keep reading the lookup while the report is open. The rows show only the lookup, never an
  // older board poll. One poll at a time, and a failed poll keeps what the rows show.
  const polls = items.length > 0 && typeof lookup === "object";
  useEffect(() => {
    if (!polls) return;
    const timer = window.setInterval(() => {
      if (polling.current) return;
      polling.current = true;
      void loadFollowUps(true)
        .catch(() => {})
        .finally(() => (polling.current = false));
    }, 4000);
    return () => window.clearInterval(timer);
    // loadFollowUps reads only lookupPath.
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, [polls, lookupPath]);
  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 2000);
    return () => window.clearTimeout(timer);
  }, [copied]);
  return (
    <HouseCard
      role="region"
      aria-label={
        !hasReport
          ? "Reviewer follow-ups"
          : plan
            ? "Plan report"
            : findingsOnly
              ? "Findings"
              : "Agent report"
      }
      className="mt-6 p-4"
    >
      {hasReport && (
        <>
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-sm font-semibold">
              {plan
                ? "Plan (no code changes)"
                : findingsOnly
                  ? "Findings"
                  : "Agent report"}
            </h3>
            <Button
              size="sm"
              variant="text"
              aria-label="Copy report as markdown"
              onClick={() => {
                void navigator.clipboard
                  .writeText(report)
                  .then(() => setCopied(true))
                  .catch(onCopyError);
              }}
            >
              {copied ? (
                <>
                  <Check size={13} /> Copied
                </>
              ) : (
                <>
                  <Copy size={13} /> Copy markdown
                </>
              )}
            </Button>
          </div>
          {findingsOnly && (
            <p className="mt-1 text-xs text-muted-foreground">
              This run changed no files. Its final message is the result.
            </p>
          )}
          <Markdown
            source={report}
            className="mt-3 text-sm leading-6 text-foreground/80"
          />
          {plan && (
            <div className="mt-4 border-t border-border pt-3">
              <h4 className="text-sm font-semibold text-muted-foreground">
                Plan
              </h4>
              {"error" in plan ? (
                <p className="mt-2 text-sm text-destructive">{plan.error}</p>
              ) : !plan.subtasks.length ? (
                <p className="mt-2 text-sm text-muted-foreground">
                  No subtasks: the plan needs no new cards.
                </p>
              ) : (
                <>
                  <ol className="mt-2 list-decimal space-y-1 pl-5 text-sm">
                    {plan.subtasks.map((task) => (
                      <li key={task.id}>
                        {task.title}
                        {task.dependsOn.length > 0 && (
                          <span className="text-muted-foreground">
                            {" "}
                            (after {task.dependsOn.join(", ")})
                          </span>
                        )}
                      </li>
                    ))}
                  </ol>
                  <Button
                    className="mt-3"
                    size="sm"
                    variant="secondary"
                    disabled={planMade || planCreated}
                    onClick={() =>
                      void onCreatePlan().then((ok) => {
                        setPlanMade(ok);
                        setPlanFailed(!ok);
                      })
                    }
                  >
                    {planMade || planCreated
                      ? "Cards already created from this card"
                      : `Create ${plan.subtasks.length} Ready cards`}
                  </Button>
                  {planFailed && (
                    <p className="mt-2 text-xs text-destructive">
                      Topiary could not create every card. Try again to create
                      the rest.
                    </p>
                  )}
                </>
              )}
            </div>
          )}
        </>
      )}
      {items.length > 0 && (
        <div className={hasReport ? "mt-4 border-t border-border pt-3" : ""}>
          <h4 className="text-sm font-semibold text-muted-foreground">
            Follow-ups
          </h4>
          <ul className="mt-2 space-y-2">
            {items.map((item, index) => {
              const loaded = typeof lookup === "object";
              const card = loaded ? lookup[item.key] : undefined;
              const fromReviewer = index >= reported.length;
              const title = card?.title ?? item.title;
              const state = followUpState(card, isInScope(item));
              const fresh = loaded && state === "new";
              const undecided = fresh || state === "triage";
              return (
                <li
                  key={item.key}
                  // The actions wrap under the title, then onto more lines, when the panel is narrow.
                  className="flex flex-wrap items-start justify-between gap-x-3 gap-y-2 text-sm"
                  data-testid="follow-up"
                >
                  <div className="min-w-0 flex-[1_1_14rem] break-words">
                    {title}
                    {fromReviewer && (
                      <>
                        <span className="ml-2 text-xs text-muted-foreground">
                          From the reviewer
                        </span>
                        {/* No report text holds a reviewer suggestion's details, so they show before any decision. */}
                        <Markdown
                          source={item.body}
                          className="mt-1 text-xs leading-5 text-muted-foreground"
                        />
                      </>
                    )}
                  </div>
                  <span className="ml-auto flex flex-wrap items-center justify-end gap-2">
                    {state !== "new" && (
                      <span className="text-xs text-muted-foreground">
                        {followUpLabels[state]}
                      </span>
                    )}
                    {fresh && onAddToScope && (
                      <Button
                        size="sm"
                        variant="secondary"
                        disabled={deciding !== null}
                        onClick={() => void onAddToScope(scopeText(item))}
                      >
                        Add to scope
                      </Button>
                    )}
                    {fresh && (
                      <Button
                        size="sm"
                        variant="secondary"
                        disabled={deciding !== null}
                        onClick={() => void decide(item, "triage", title)}
                      >
                        Add to Triage
                      </Button>
                    )}
                    {undecided && (
                      <>
                        <Button
                          size="sm"
                          variant="secondary"
                          disabled={deciding !== null}
                          onClick={() => void decide(item, "start", title)}
                        >
                          Start
                        </Button>
                        <Button
                          size="sm"
                          variant="text"
                          disabled={deciding !== null}
                          onClick={() => void decide(item, "drop", title)}
                        >
                          Drop
                        </Button>
                      </>
                    )}
                  </span>
                </li>
              );
            })}
          </ul>
          {lookup === "loading" && (
            <p className="mt-2 text-xs text-muted-foreground">
              Checking which follow-ups already have cards…
            </p>
          )}
          {lookup === "failed" && (
            <p
              role="alert"
              className="mt-2 flex flex-wrap items-center gap-2 text-xs text-destructive"
            >
              Could not check which follow-ups already have cards.
              <Button size="sm" variant="text" onClick={retryLookup}>
                Retry
              </Button>
            </p>
          )}
        </div>
      )}
    </HouseCard>
  );
}

/**
 * The job to keep when the server sends one: it only replaces the one on screen when its checklist revision is not
 * older. Every save and every re-review moves the revision on, so a late poll or save answer is an older picture of
 * the whole job and never brings back a review that a re-review replaced.
 */
function newerChecklist(
  current: AutoReviewJob | undefined,
  incoming: AutoReviewJob,
): AutoReviewJob {
  return current &&
    (incoming.humanChecksRevision ?? 0) < (current.humanChecksRevision ?? 0)
    ? current
    : incoming;
}

/** The checks the agent reviewer left for a person on this run, with whether each is ticked. */
function humanChecks(
  job: AutoReviewJob | undefined,
): { text: string; ticked: boolean }[] {
  try {
    const ticked = new Set<number>(
      job?.humanChecksTicked ? JSON.parse(job.humanChecksTicked) : [],
    );
    const checks: string[] = job?.humanChecks
      ? JSON.parse(job.humanChecks)
      : [];
    return checks.map((text, index) => ({ text, ticked: ticked.has(index) }));
  } catch {
    return [];
  }
}

/** The reviewer's checklist for a person. Without `onToggle` it only shows what was ticked. */
function HumanChecks({
  job,
  onToggle,
}: {
  job: AutoReviewJob;
  onToggle?: (index: number, ticked: boolean) => void;
}) {
  const checks = humanChecks(job);
  if (!checks.length) return null;
  const done = checks.filter((check) => check.ticked).length;
  return (
    <div aria-label="Checks for you" role="group">
      <div className="flex items-baseline justify-between gap-3">
        <span className="font-semibold">Checks for you</span>
        <span className="tabular-nums text-muted-foreground">
          {done} of {checks.length} done
        </span>
      </div>
      <ul className="mt-1 space-y-1">
        {checks.map((check, index) => (
          <li key={index}>
            <label className="flex items-start gap-2 leading-6">
              <Checkbox
                className="mt-1"
                checked={check.ticked}
                disabled={!onToggle}
                onCheckedChange={(checked) =>
                  onToggle?.(index, checked === true)
                }
              />
              <span
                className={`min-w-0 wrap-anywhere ${check.ticked ? "text-muted-foreground" : "text-foreground/80"}`}
              >
                {check.text}
              </span>
            </label>
          </li>
        ))}
      </ul>
    </div>
  );
}

type FollowUpState = "new" | "scope" | "triage" | "started" | "dropped";
const followUpLabels: Record<Exclude<FollowUpState, "new">, string> = {
  scope: "In scope",
  triage: "In Triage",
  started: "Started",
  dropped: "Dropped",
};

/**
 * Where a report's follow-up stands: not yet a card, added to this card's scope, waiting in Triage, moved on to Ready
 * or beyond (or archived), or closed without a run.
 */
function followUpState(
  card: Card | undefined,
  inScope: boolean,
): FollowUpState {
  if (!card) return inScope ? "scope" : "new";
  if (card.status === "triage") return "triage";
  // An archived follow-up counts as started even with no run: Today's card list never holds archived cards, so the
  // board and Today agree only if archiving alone decides it.
  return card.status === "done" && card.attempts === 0 ? "dropped" : "started";
}

/**
 * What the agent reviewer asked for: a send-back's changes, or a hand-off's requests (kept out of `changes`, which
 * counts toward the send-back limit). Blockers first.
 */
function reviewerFindings(job: AutoReviewJob) {
  return readFindings(job.changes || job.requests);
}

/** A review's details without the findings JSON an older hand-off appended to its reason; the findings show below it. */
function reviewDetails(job: AutoReviewJob): string {
  return job.details.startsWith("Agent requested changes: ") &&
    reviewerFindings(job).length
    ? job.details.replace(/ \[\{(?:"path":[\s\S]*|"?[a-z]*)$/, "")
    : job.details;
}

/** Each attempt's agent review and the changes a person requested, newest attempt first. */
function ReviewHistory({
  entries,
  onTick,
  tickRunId,
}: {
  entries: {
    attempt: number;
    job?: AutoReviewJob;
    requested: ReviewComment[];
  }[];
  /** Ticks a check on the run awaiting a decision; older runs' checklists only show what was ticked. */
  onTick?: (index: number, ticked: boolean) => void;
  tickRunId?: string;
}) {
  if (!entries.length)
    return (
      <p className="mt-4 text-sm text-muted-foreground">No reviews yet.</p>
    );
  return (
    <ol className="mt-4 space-y-4 text-xs">
      {entries.map(({ attempt, job, requested }) => (
        <li key={attempt}>
          <HouseCard>
            <div className="font-semibold">Attempt {attempt}</div>
            {job && (
              <div className="mt-2">
                <strong>
                  Agent review:{" "}
                  {job.state === "running"
                    ? "checking"
                    : job.state === "merged"
                      ? "merged locally"
                      : job.state === "pull_request"
                        ? "approved; pull request opened"
                        : job.state === "approved"
                          ? "approved; waiting for your Approve"
                          : job.requeued
                            ? "interrupted by a restart, queued again"
                            : readFindings(job.changes).length
                              ? "sent back to the implementer"
                              : "needs you"}
                </strong>{" "}
                <AgentBadge
                  phase="Review"
                  agent={job.agent}
                  pending={job.state === "running"}
                />{" "}
                <CostBadge usage={job} label="Review cost" />
                {job.details && (
                  <p className="mt-1 whitespace-pre-wrap text-muted-foreground">
                    {reviewDetails(job)}
                  </p>
                )}
                {humanChecks(job).length > 0 && (
                  <div className="mt-2">
                    <HumanChecks
                      job={job}
                      onToggle={job.runId === tickRunId ? onTick : undefined}
                    />
                  </div>
                )}
              </div>
            )}
            {job &&
              readCriteria(job.criteria).map((criterion, index) => (
                <p
                  key={index}
                  data-testid="reviewer-criterion"
                  className="mt-2 whitespace-pre-wrap break-words text-muted-foreground"
                >
                  <span className="font-medium text-foreground/80">
                    {criterion.id} {criterion.verdict}
                  </span>
                  {criterion.evidence && `: ${criterion.evidence}`}
                </p>
              ))}
            {job &&
              reviewerFindings(job).map((finding, index) => (
                <div
                  key={index}
                  data-testid="reviewer-finding"
                  className="mt-2 whitespace-pre-wrap break-words text-muted-foreground"
                >
                  <span className="font-medium text-foreground/80">
                    {findingHeading(finding) || "Requested change"} on{" "}
                    {findingPlace(finding)}
                  </span>
                  <p>{finding.why}</p>
                  {finding.fix && <p>Fix: {finding.fix}</p>}
                </div>
              ))}
            {requested.map((comment) => (
              <p
                key={comment.id}
                className="mt-2 whitespace-pre-wrap text-muted-foreground"
              >
                <span className="font-medium text-foreground/80">
                  {comment.path
                    ? `Requested change on ${comment.path}:${comment.fileLine ?? comment.line}:`
                    : "Requested change:"}
                </span>{" "}
                {comment.body}
              </p>
            ))}
          </HouseCard>
        </li>
      ))}
    </ol>
  );
}
