import type { UsageFields } from "./usage.js";
import type { Card, CardPriority, CardStatus } from "../shared/wire.js";
import type {
  Attachment,
  AutoReviewEntry,
  AutoReviewJob as AutoReviewJobWire,
  Chat as ChatWire,
  ChatLive,
  ChatMessage,
  ChatPart,
  DiscussionMessage,
  DraftWithHooks,
  ListedBoard,
  MergeFailure,
  ReviewComment,
  ReviewDiff as ReviewDiffWire,
  Settings,
} from "../shared/api.js";
import type { Tone } from "./components/ui/badge";

export type { Card, ReviewWait, Run } from "../shared/wire.js";
export {
  agentApproved,
  approveAllOrder,
  approveInOrder,
  atSendBackLimit,
  cardActivity,
  maxReviewerSendBacks,
  handoffAction,
  mergesLocally,
  sendBackText,
  needsYouLabels,
  needsYouStatuses,
  needsYourReview,
  quietAfterMs,
  reviewActionLabels,
  reviewActionText,
  reviewOrder,
  reviewWaitLabels,
  reviewWaitText,
  searchRank,
  todaySections,
  waitingOn,
} from "../shared/card-state.js";
export type { ApproveAllResult } from "../shared/card-state.js";
export type Status = CardStatus;
/** Each card status's house tone. src/style.css maps the --status-* colours the same way. */
export const statusTone: Record<Status, Tone> = {
  triage: "neutral",
  ready: "attention",
  running: "info",
  review: "success",
  failed: "danger",
  interrupted: "warning",
  done: "neutral",
  archived: "other",
};
/** A status as its lane is titled on the board. */
export const laneName = (status: Status) =>
  status === "archived" ? "Archive" : status[0].toUpperCase() + status.slice(1);
/**
 * A board in the board list (shared/api.ts). The UI also renders boards it built itself or got from older servers, so
 * only the fields every view reads are required.
 */
export type Board = Pick<
  ListedBoard,
  | "id"
  | "repo"
  | "icon"
  | "color"
  | "autoReviewEnabled"
  | "autoReviewEnabledAt"
  | "autoPickupEnabled"
  | "pickupConcurrency"
  | "pickupDailyLimit"
  | "autoPickupStarts"
  | "autoPickupNextAt"
  | "autoPickupEnabledAt"
  | "autoPickupError"
> &
  Partial<ListedBoard>;
/** An agent review (shared/api.ts); the hand-off and human-check fields are optional for reviews from older servers. */
export type AutoReviewJob = Pick<
  AutoReviewJobWire,
  | "cardId"
  | "runId"
  | "state"
  | "details"
  | "fingerprint"
  | "startedAt"
  | "finishedAt"
  | "agent"
  | "interruptions"
  | "requeued"
  | "changes"
> &
  Partial<
    Pick<
      AutoReviewJobWire,
      | "humanChecks"
      | "requests"
      | "criteria"
      | "verdict"
      | "handoff"
      | "noVerdict"
      | "reviewedTree"
      | "humanChecksTicked"
      | "humanChecksRevision"
      | "humanChecksGeneration"
    >
  > &
  Partial<Pick<AutoReviewEntry, "reviewAgain">> &
  UsageFields;
/** Settings as the API serves them (shared/api.ts); fields added after the first release are optional for older servers. */
export type TopiarySettings = Pick<
  Settings,
  | "confirmRunStart"
  | "notifyOnReview"
  | "cardDetailsLayout"
  | "theme"
  | "density"
> &
  Partial<Settings>;
export type { ReviewComment };
export type MergeConflict = MergeFailure;
/** The Approve dialog's starting point for a new pull request; see server/pr-draft.ts. */
/** The Approve dialog's starting point for a new pull request (shared/api.ts); `hooks` is absent from older servers. */
export type PullRequestDraft = Omit<DraftWithHooks, "hooks"> &
  Partial<Pick<DraftWithHooks, "hooks">>;
/** A run's diff (shared/api.ts), with the card the UI loaded it for. */
export type ReviewDiff = ReviewDiffWire & { cardId: string };
export type Priority = CardPriority;
export const PRIORITY_MIN = -100;
export const PRIORITY_MAX = 100;
export const priorityLabel = (value: number) =>
  value > 0
    ? `Priority ${value}`
    : value < 0
      ? `Priority ${value} (below normal)`
      : "Normal priority";
/** Parse a typed priority; null when it is not a whole number in range. */
export const parsePriorityInput = (text: string): Priority | null => {
  const value = Number(text);
  return text.trim() !== "" &&
    Number.isInteger(value) &&
    value >= PRIORITY_MIN &&
    value <= PRIORITY_MAX
    ? value
    : null;
};
/** Warmer for higher priority: grey at 0, amber from 1, orange from 50, red from 90. */
export const priorityTone = (value: number) =>
  value >= 90
    ? "text-red-400"
    : value >= 50
      ? "text-orange-400"
      : value > 0
        ? "text-amber-400"
        : "text-muted-foreground";
// Stable sort: equal priorities keep the server's existing order.
const byPriority = <T extends { priority?: number }>(items: T[]) =>
  [...items].sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0));
export const cardSorts = {
  priority: "Priority",
  updated: "Recently updated",
  newest: "Newest",
  oldest: "Oldest",
  title: "Title",
} as const;
export type CardSort = keyof typeof cardSorts;
export const isCardSort = (value: unknown): value is CardSort =>
  typeof value === "string" && Object.hasOwn(cardSorts, value);
type Sortable = {
  title: string;
  priority?: number;
  createdAt: string;
  updatedAt: string;
};
const time = (value: string) => Date.parse(value) || 0;
/** Orders a lane's cards. Ties fall back to priority, then the server's order. */
export const sortCards = <T extends Sortable>(items: T[], sort: CardSort) => {
  const prioritized = byPriority(items);
  if (sort === "priority") return prioritized;
  const compare: Record<
    Exclude<CardSort, "priority">,
    (a: T, b: T) => number
  > = {
    updated: (a, b) => time(b.updatedAt) - time(a.updatedAt),
    newest: (a, b) => time(b.createdAt) - time(a.createdAt),
    oldest: (a, b) => time(a.createdAt) - time(b.createdAt),
    title: (a, b) =>
      a.title.localeCompare(b.title, undefined, { sensitivity: "base" }),
  };
  return prioritized.sort(compare[sort]);
};
export type CountKey = Status | "reviewWaiting";
/** The `cardCounts` bucket a card falls in. */
export const countKey = (card: Card): CountKey =>
  card.status === "review" && card.reviewWait ? "reviewWaiting" : card.status;

/**
 * Lanes a board card can be dragged to. Mirrors the card's own buttons: Move to Ready or Triage,
 * Mark done (never-run cards only), Start or Run again, Archive, and Restore to Done. Moves that need
 * a diff review, an approval, or a worktree check (Review, Interrupted, Reopen) stay as buttons.
 */
export function dropTargets(card: Card): Status[] {
  const unrun = !card.attempts;
  // The server refuses any run while a dependency is unfinished (runs/I1).
  const start: Status[] = card.blocked ? [] : ["running"];
  switch (card.status) {
    case "triage":
      return unrun ? ["ready", "done"] : ["ready"];
    case "ready":
      return unrun ? ["triage", ...start, "done"] : start;
    case "failed":
      return ["ready", ...start];
    case "done":
      return ["archived"];
    case "archived":
      return ["done"];
    default:
      return [];
  }
}
/** The lanes every one of these cards can move to, so a bulk move never half-applies. */
export const sharedDropTargets = (cards: Card[]): Status[] =>
  cards.length === 0
    ? []
    : cards
        .map(dropTargets)
        .reduce((shared, targets) =>
          shared.filter((status) => targets.includes(status)),
        );
/**
 * The Triage cards that move to Ready along with a Triage card: everything it waits on that is still in
 * Triage, and what those wait on in turn. Cards already further along are left out and not followed.
 */
export const readyCompanions = (card: Card, cards: Card[]): Card[] => {
  if (card.status !== "triage") return [];
  const byId = new Map(cards.map((item) => [item.id, item]));
  const seen = new Set([card.id]);
  const found: Card[] = [];
  const queue = [card];
  for (let next = queue.shift(); next; next = queue.shift())
    for (const id of next.dependsOn ?? []) {
      const parent = byId.get(id);
      if (!parent || parent.status !== "triage" || seen.has(id)) continue;
      seen.add(id);
      found.push(parent);
      queue.push(parent);
    }
  return found;
};

/** A file attached to a card, or to one of its discussion messages (`messageId`). */
export type { Attachment };

/** One message in a card's Discuss chat; "error" is a failed agent reply. */
export type { DiscussionMessage };

/**
 * A board chat: a general agent session about one repo. `title` is the first line of the first message, `topic` a
 * few-word summary of it (empty until written). `pending` is set while the agent is replying. `unread` counts agent
 * turns that finished while nobody was looking at the chat.
 */
/** A board chat (shared/api.ts), with `pending` from the chat list; `topic` and `unread` are absent from older servers. */
export type Chat = Omit<ChatWire, "topic" | "unread"> &
  Partial<Pick<ChatWire, "topic" | "unread">> & { pending?: boolean };
/** What an agent turn did, in order: reply text and the tools it ran. */
export type { ChatPart };
export type { ChatMessage };
/** The reply being written; null when the agent is idle. */
export type { ChatLive };
/** `items` sorted by the saved id order; ids not in the order (new repos) keep their place after the ordered ones. */
export function applyOrder<T extends { id: string }>(
  items: T[],
  order: string[],
) {
  const rank = (id: string) => {
    const index = order.indexOf(id);
    return index === -1 ? order.length : index;
  };
  return items
    .map((item, index) => ({ item, index }))
    .sort((a, b) => rank(a.item.id) - rank(b.item.id) || a.index - b.index)
    .map((entry) => entry.item);
}
/** The ids of `items` with `from` moved to sit before `before`, or to the end when `before` is null. */
export function moveId(
  items: { id: string }[],
  from: string,
  before: string | null,
) {
  const ids = items.map((item) => item.id).filter((id) => id !== from);
  const at = before === null ? -1 : ids.indexOf(before);
  ids.splice(at === -1 ? ids.length : at, 0, from);
  return ids;
}
