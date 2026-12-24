// Where a card stands, as the UI and the CLI (scripts/cli-*.mjs) both show it. The CLI loads this file through Node's
// type stripping, so import only types here: a value import would need a ".ts" specifier Node can resolve.
import type { Card, CardStatus, ReviewAction, ReviewWait } from "./wire.js";
import type { PullRequestHead, RepoBoard, RunningItem } from "./api.js";

/**
 * Whether Approve merges a board's cards into local main: not on a pull-request board, and not where GitHub's main
 * only accepts pull requests unless someone chose Local merge. Approve all and its lane button follow it too.
 */
export const mergesLocally = (board: {
  integration?: string;
  githubMainProtected?: boolean | null;
  integrationChosen?: boolean;
}): boolean =>
  board.integration !== "github-pr" &&
  !(board.githubMainProtected && !board.integrationChosen);

/** The longest text one message to the agent holds, whether it asks something or requests changes. */
export const messageLimit = 4000;

type CardRef = { id: string; title: string };
/** What Approve all did: the cards it merged, the card it stopped at and why, and the cards it did not merge. */
export type ApproveAllResult = {
  merged: CardRef[];
  stopped: (CardRef & { reason: string }) | null;
  notMerged: CardRef[];
};

/** Approve all's order: oldest first, as the Today page lists them. */
export const approveAllOrder = <T extends CardRef & { updatedAt: string }>(
  cards: T[],
): T[] =>
  [...cards].sort(
    (a, b) =>
      a.updatedAt.localeCompare(b.updatedAt) || a.id.localeCompare(b.id),
  );

/**
 * Approve all, for the web app and `topiary approve-approved`: approves `cards` oldest first with the single-card Approve
 * (`approve`), one at a time, and stops at the first that fails. It keeps no state of its own, so every card it got to is
 * a normal approval, and if it dies part-way the rest simply wait in Review.
 */
export async function approveInOrder<T extends CardRef & { updatedAt: string }>(
  cards: T[],
  approve: (card: T) => Promise<unknown>,
): Promise<ApproveAllResult> {
  const ordered = approveAllOrder(cards),
    ref = (card: T): CardRef => ({ id: card.id, title: card.title });
  const merged: CardRef[] = [];
  for (const [index, card] of ordered.entries()) {
    try {
      await approve(card);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      return {
        merged,
        stopped: { ...ref(card), reason },
        notMerged: ordered.slice(index).map(ref),
      };
    }
    merged.push(ref(card));
  }
  return { merged, stopped: null, notMerged: [] };
}

export const reviewActionLabels: Record<ReviewAction, string> = {
  pr_ready: "PR ready",
  accept_findings: "Accept report",
  agent_approved: "Agent approved",
  needs_you: "Needs you",
  changes_requested: "Changes requested",
  review_stopped: "Review stopped",
  resolve_threads: "Resolve threads",
};

/**
 * What the agent reviewer's hand-off asks of you, from its job: the review stopped before a verdict, its last verdict
 * asked for changes, or anything else. The card's `reviewAction` and its Reviews tab both read it.
 */
export const handoffAction = (job: {
  verdict?: string;
  noVerdict?: number;
}): Extract<
  ReviewAction,
  "needs_you" | "changes_requested" | "review_stopped"
> =>
  job.noVerdict
    ? "review_stopped"
    : job.verdict === "request_changes"
      ? "changes_requested"
      : "needs_you";
export const reviewWaitLabels: Record<ReviewWait, string> = {
  agent_review: "Agent reviewing",
  ci_fix: "CI fix queued",
  github: "Waiting on GitHub",
  rerun_queued: "Rerun queued",
};

/**
 * Times the agent reviewer may send a card back to its implementer before its next request for changes goes to a
 * person. Each board sets its own (`reviewerSendBackLimit`); 0 sends every request for changes to a person.
 */
export const reviewerSendBackLimit = { default: 10, min: 0, max: 99 } as const;

type SendBackCard = Pick<
  Card,
  "status" | "reviewerSendBacks" | "reviewerSendBackLimit"
>;

/** A card still in progress at the send-back limit: the agent reviews it again, but a request for changes goes to you. */
export const atSendBackLimit = (card: SendBackCard): boolean =>
  (card.reviewerSendBacks ?? 0) >= card.reviewerSendBackLimit &&
  card.status !== "done" &&
  card.status !== "archived";

/**
 * How close a card is to the agent reviewer handing it to you: "Sent back 1/2", and at the limit what happens next.
 * Empty when the card was never sent back or its board has auto-review off (`reviewerSendBacks` is null).
 */
export const sendBackText = (card: SendBackCard): string => {
  const count = card.reviewerSendBacks;
  if (!count) return "";
  const text = `Sent back ${count}/${card.reviewerSendBackLimit}`;
  return atSendBackLimit(card)
    ? `${text} · next request for changes goes to you`
    : text;
};

/** A Review card you can act on now, rather than one an agent, CI or GitHub still has. */
export const needsYourReview = (card: Pick<Card, "status" | "reviewWait">) =>
  card.status === "review" && !card.reviewWait;

/** An agent reviewer approved the card; it waits only for your Approve, not for you to fix something. */
export const agentApproved = (
  card: Pick<Card, "status" | "reviewWait" | "reviewAction">,
) => needsYourReview(card) && card.reviewAction === "agent_approved";

/** The next step on a Review card you can act on, or "" while it is waiting or the step is not known yet. */
export const reviewActionText = (
  card: Pick<Card, "status" | "reviewWait" | "reviewAction">,
): string =>
  needsYourReview(card) && card.reviewAction
    ? reviewActionLabels[card.reviewAction]
    : "";

/** The label for a Review card's wait; a queued agent review says where it stands. */
export const reviewWaitText = (
  card: Pick<Card, "reviewWait" | "reviewQueue">,
): string =>
  card.reviewWait === "agent_review" && card.reviewQueue
    ? `Waiting for agent review (#${card.reviewQueue.position} of ${card.reviewQueue.of})`
    : card.reviewWait
      ? reviewWaitLabels[card.reviewWait]
      : "";

/** A running agent silent for this long is shown as quiet. Long tool calls (a test suite) can be quiet too. */
export const quietAfterMs = 5 * 60_000;

/**
 * Whether work is happening on the card right now: an agent is `working`, the card is `waiting` on something
 * outside Topiary, or a running agent has gone `quiet`. Null when nothing is in flight.
 */
export function cardActivity(
  card: Pick<Card, "status" | "lastActivityAt" | "reviewWait" | "reviewQueue">,
  now = Date.now(),
  quietAfter = quietAfterMs,
): "working" | "waiting" | "quiet" | null {
  if (card.status === "running")
    return card.lastActivityAt &&
      now - Date.parse(card.lastActivityAt) > quietAfter
      ? "quiet"
      : "working";
  if (card.status === "review" && card.reviewWait)
    return card.reviewWait === "agent_review" && !card.reviewQueue
      ? "working"
      : "waiting";
  return null;
}

/** A dependency is finished once it is Done or archived. */
const isFinished = (status: CardStatus) =>
  status === "done" || status === "archived";

/**
 * The cards this card still waits on, from the cards the caller already has. Only Today's list
 * leaves cards out, and only archived (finished) ones, so a missing dependency is skipped.
 */
export const waitingOn = <T extends Pick<Card, "id" | "status">>(
  card: Pick<Card, "blocked" | "dependsOn">,
  cards: T[],
): T[] =>
  card.blocked
    ? (card.dependsOn ?? [])
        .map((id) => cards.find((item) => item.id === id))
        .filter((item): item is T => !!item && !isFinished(item.status))
    : [];

/**
 * The search behind the command palette and the TUI's /: an item matches when its label and keywords hold every
 * word of the query. Labels that start with the first word come first; the rest keep their order.
 */
export const searchRank = <T extends { label: string; keywords?: string }>(
  items: T[],
  query: string,
) => {
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!terms.length) return items;
  const found = items.filter((item) => {
    const text = `${item.label} ${item.keywords ?? ""}`.toLowerCase();
    return terms.every((term) => text.includes(term));
  });
  const lead = (item: T) =>
    item.label.toLowerCase().startsWith(terms[0]) ? 0 : 1;
  return found.sort((a, b) => lead(a) - lead(b));
};

// What each status asks of you on Today. Statuses not listed (Triage, Ready, Archived) stay on their boards.
export const needsYouLabels: Partial<Record<CardStatus, string>> = {
  review: "Review",
  failed: "Failed",
  interrupted: "Interrupted",
};
export const needsYouStatuses = Object.keys(needsYouLabels) as CardStatus[];
const oldestFirst = (a: Pick<Card, "updatedAt">, b: Pick<Card, "updatedAt">) =>
  a.updatedAt.localeCompare(b.updatedAt);

/**
 * Review cards in the order the queue walks them: the longest-waiting first. Cards an agent, CI or GitHub
 * still has are left out until they need you.
 */
export const reviewOrder = (cards: Card[]) =>
  cards.filter(needsYourReview).sort(oldestFirst);

/**
 * Today's lists across every board, for the web page and the terminal alike. `attention` needs you (Review, then
 * Failed and Interrupted, oldest first); `approved` waits only for your Approve, so it stays out of attention;
 * `running` is in flight, an agent's review included; `finished` is Done since `since`, newest first.
 */
export function todaySections(cards: Card[], since: string) {
  const attention = cards
    .filter(
      (card) =>
        card.status in needsYouLabels &&
        (card.status !== "review" ||
          (needsYourReview(card) && !agentApproved(card))),
    )
    .sort(
      (a, b) =>
        needsYouStatuses.indexOf(a.status) -
          needsYouStatuses.indexOf(b.status) || oldestFirst(a, b),
    );
  const approved = cards.filter(agentApproved).sort(oldestFirst);
  const running = cards.filter(
    (card) =>
      card.status === "running" ||
      (card.status === "review" && card.reviewWait),
  );
  const finished = cards
    .filter((card) => card.status === "done" && card.updatedAt > since)
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return { attention, approved, running, finished };
}

/** A card waiting for you in the running view: what a pane needs to show it, not the whole card. */
const waitingCard = (card: Card) => ({
  id: card.id,
  title: card.title,
  repo: card.repo,
  status: card.status,
  reviewWait: card.reviewWait,
  reviewAction: card.reviewAction,
  reviewSince: card.reviewSince,
  updatedAt: card.updatedAt,
  failureSummary: card.failureSummary,
  // A Review card has no next step while its pull request's checks fail or it was closed; these let a pane say which.
  prState: card.prState,
  prChecks: card.prChecks,
});

const laneCard = ({ id, title, repo, blocked }: Card) => ({
  id,
  title,
  repo,
  blocked,
});

/**
 * Every board at once, for `topiary running` and `GET /api/running/view`. `work` is `/api/running`, the server's
 * scheduler state: the runs, agent reviews, PR drafts and automatic PR openings going now, shown longest first, and
 * those it has queued (hook fixes waiting for a run slot, drafts waiting for a drafting slot, cards waiting to have their
 * PR opened). Then the cards waiting for you, as Today lists them, leaving out cards Topiary carries on with
 * (`continues`: all of `work` but a PR draft written at Review for the Approve dialog) and cards whose start is queued;
 * and how many will start without you: those queued items, Ready cards pickup will choose (on boards with pickup on and
 * no integration error, not waiting on a dependency), queued starts and agent reviews in line. A card counts once per
 * kind, so a draft still running from an earlier attempt does not hide its queued run or review. Ready and Triage
 * cards keep the input's board order for sidebars that show those lanes.
 */
export function runningView(
  work: RunningItem[],
  cards: Card[],
  boards: Pick<RepoBoard, "repo" | "autoPickupEnabled" | "integrationError">[],
) {
  const handled = new Set(
    work.filter((item) => item.continues).map((item) => item.cardId),
  );
  const doing = (kind: RunningItem["kind"]) =>
    new Set(
      work
        .filter((item) => !item.queued && item.kind === kind)
        .map((item) => item.cardId),
    );
  const running = doing("run"),
    reviewing = doing("review");
  const pickup = new Set(
    boards
      .filter((item) => item.autoPickupEnabled && !item.integrationError)
      .map((item) => item.repo),
  );
  const waiting = cards
    .filter(
      (card) =>
        needsYouStatuses.includes(card.status) &&
        !handled.has(card.id) &&
        !card.startQueued &&
        (card.status !== "review" || needsYourReview(card)),
    )
    .sort(
      (a, b) =>
        needsYouStatuses.indexOf(a.status) -
          needsYouStatuses.indexOf(b.status) ||
        (a.updatedAt ?? "").localeCompare(b.updatedAt ?? ""),
    )
    .map(waitingCard);
  const queued = (kind: RunningItem["kind"]) =>
    work.filter((item) => item.queued && item.kind === kind).length;
  const runs =
    cards.filter(
      (card) =>
        !running.has(card.id) &&
        (card.startQueued ||
          (card.status === "ready" && !card.blocked && pickup.has(card.repo))),
    ).length + queued("run");
  const reviews = cards.filter(
    (card) =>
      !reviewing.has(card.id) &&
      card.reviewWait === "agent_review" &&
      card.reviewQueue,
  ).length;
  const drafts = queued("draft"),
    prs = queued("pr");
  return {
    active: work
      .filter((item) => !item.queued)
      .sort((a, b) => (a.startedAt ?? "").localeCompare(b.startedAt ?? "")),
    waiting,
    ready: cards.filter((card) => card.status === "ready").map(laneCard),
    triage: cards.filter((card) => card.status === "triage").map(laneCard),
    queued: {
      total: runs + reviews + drafts + prs,
      runs,
      reviews,
      drafts,
      prs,
    },
  };
}

/** What Approve does to a card, for the button's name and the line beside it. */
export type ApproveAction = {
  /** `none`: a run that changed no files leaves nothing to approve while its pull request is open. */
  kind: "accept" | "merge" | "open" | "pull-request" | "none";
  label: string;
  says: string;
};

/**
 * What the approve action does, named after its result. The web app and `topiary tui` both show it. `review` is null
 * until the review has loaded. A draft state or pull request head nobody has read yet gets words true either way.
 */
export function approveAction(
  board: {
    integration?: string;
    autoMergeEnabled?: boolean;
    mergeMethod?: string | null;
  },
  card: Pick<Card, "prState" | "prNumber"> &
    Partial<Pick<Card, "prDraft" | "prOverrideUrl" | "reviewAction">>,
  review: { files?: unknown[]; pullRequestHead?: PullRequestHead } | null,
): ApproveAction {
  const pr = `PR #${card.prNumber}`,
    open = card.prState === "OPEN";
  const count = review?.files?.length;
  const files =
    count === undefined
      ? "the reviewed work"
      : `${count} changed file${count === 1 ? "" : "s"}`;
  if (
    count === 0 ||
    (count === undefined && card.reviewAction === "accept_findings")
  )
    return open
      ? {
          kind: "none",
          label: "",
          says: `This run changed no files and ${pr} is still open. Close the card, or say what to change.`,
        }
      : {
          kind: "accept",
          label: "Accept report",
          says: "Moves the card to Done. No files changed, so nothing merges.",
        };
  if (board.integration !== "github-pr")
    return {
      kind: "merge",
      label: "Merge into local main",
      says: `Commits ${files}, merges into main on this machine and moves the card to Done.`,
    };
  // Only a board whose pull requests merge directly, with automatic merging off, leaves the merge to a person.
  const merges = board.autoMergeEnabled
    ? "Topiary may merge it once its checks pass."
    : board.mergeMethod === "direct"
      ? "This doesn't merge it."
      : board.mergeMethod
        ? "The merge queue may merge it after that."
        : "";
  const say = (...parts: string[]) => parts.filter(Boolean).join(" ");
  if (!open)
    return {
      kind: "open",
      label: "Open PR…",
      says: say(
        `Opens a pull request with ${files}. You can edit its title and description first.`,
        merges,
      ),
    };
  const act = (label: string, ...says: string[]): ApproveAction => ({
    kind: "pull-request",
    label,
    says: say(...says),
  });
  // Approve works on the card's own branch, which a pull request linked by hand need not come from.
  if (card.prOverrideUrl)
    return act(
      "Push card branch",
      `Pushes ${files} to the card's own branch, then updates that branch's pull request or opens one.`,
      merges,
    );
  const draft = card.prDraft ?? null,
    head = review?.pullRequestHead ?? null;
  if (head === "ahead")
    return act(
      `Update from ${pr}`,
      `${pr} has commits this card doesn't. Brings them into the card's worktree for you to review, and pushes nothing.`,
    );
  if (head === "same")
    return draft
      ? act(
          `Mark ${pr} ready`,
          "Takes the pull request out of draft. It already has this work.",
          merges,
        )
      : act(
          `Approve ${pr}`,
          "The pull request already has this work.",
          draft === null ? "Marks it ready if it is a draft." : "",
          merges,
        );
  const ready =
    draft === null
      ? "Marks it ready if it is a draft."
      : draft
        ? "Marks it ready too."
        : "";
  return head === "lacks"
    ? act(
        `Push to ${pr}`,
        `Pushes ${files} to the pull request.`,
        ready,
        merges,
      )
    : act(
        `Approve ${pr}`,
        "Pushes any reviewed work the pull request doesn't have yet.",
        ready,
        merges,
      );
}
