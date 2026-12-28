// Response schemas for the API routes, built from the wire shapes in shared/wire.ts. server/contract.ts says which
// route answers which, and docs/openapi.json is generated from both. The server's types and the UI's (src/model.ts)
// are inferred from the schemas here, so a field added to one is added to the others. Objects are strict: a field the
// server sends but no schema names fails tests/contract.test.ts. The UI imports only types, so Zod stays out of its bundle.
import { z } from "zod";
import {
  agentPhases,
  thinkingLevels,
  type AgentPhase,
} from "./agent-models.js";
import { sharedCaches } from "./shared-caches.js";
import { mergeMethods } from "./merge-method.js";
import { card, cardStatus, logEntry, run, usageFields } from "./wire.js";
import { repoColors, repoIcons } from "../src/repo-appearance.js";
import { themeNames } from "../src/themes.js";

/** Every error answer: the message, Zod's issues when a request failed its schema, and a code and details for a conflict the client can act on. */
export const apiError = z
  .strictObject({
    error: z.string(),
    issues: z
      .array(
        z.looseObject({
          code: z.string(),
          path: z.array(z.union([z.string(), z.number()])),
          message: z.string(),
        }),
      )
      .optional(),
    code: z
      .enum([
        "merge_conflict",
        "checklist_stale",
        "card_changed",
        "session_rejected",
      ])
      .optional(),
    cardId: z.string().optional(),
    runId: z.string().optional(),
    files: z.array(z.string()).optional(),
    details: z.string().optional(),
  })
  .meta({ id: "Error" });
export const ok = z.strictObject({ ok: z.literal(true) });
/**
 * What the merge button did, as GitHub reported it afterwards: `merged`; `queued` when GitHub put the PR in its own
 * merge queue; `posted` when GitHub accepted the board's queue command as a comment (whether the queue took the PR is
 * the queue's to say); `open` when `gh` exited without merging or queuing it.
 */
export const pullRequestMerged = z.strictObject({
  outcome: z.enum(["merged", "queued", "posted", "open"]),
});
export type PullRequestMerged = z.infer<typeof pullRequestMerged>;
/** The Pi models `pi --list-models` offers; `error` says why the list is empty. */
export const modelList = z.strictObject({
  models: z.array(z.string()),
  error: z.string().optional(),
});
export type ModelList = z.infer<typeof modelList>;
/** The server log since a sequence number. `startedAt` changes when the server restarts and numbers its lines from 1 again. */
export const logPage = z.strictObject({
  startedAt: z.string(),
  entries: z.array(logEntry),
});
export type LogPage = z.infer<typeof logPage>;
/** The VAPID key a browser subscribes to push notices with. */
export const pushKey = z.strictObject({ publicKey: z.string() });
export type PushKey = z.infer<typeof pushKey>;
/** The Git root a path belongs to, and whether it has a commit for card worktrees to start from. */
export const repositoryRoot = z.strictObject({
  root: z.string(),
  hasCommit: z.boolean(),
});
export type RepositoryRoot = z.infer<typeof repositoryRoot>;
/** The cards a board visit marked as seen. */
export const cardsSeen = z.strictObject({ cardIds: z.array(z.string()) });
export type CardsSeen = z.infer<typeof cardsSeen>;
/** Whether an Approve is in progress on the card. */
export const approvalState = z.strictObject({ pending: z.boolean() });
export type ApprovalState = z.infer<typeof approvalState>;
/**
 * Where the card's open pull request stands against the reviewed work. `same`: its head is that work. `lacks`: Approve
 * pushes the work on top of it. `ahead`: it has commits the card does not. Null when Topiary cannot tell.
 */
const pullRequestHead = z.enum(["same", "lacks", "ahead"]).nullable();
export type PullRequestHead = z.infer<typeof pullRequestHead>;
/** The review without its diff, for noticing that the work or its pull request changed since the diff was loaded. */
export const reviewFingerprint = z.strictObject({
  fingerprint: z.string(),
  pullRequestHead,
});
export type ReviewFingerprint = z.infer<typeof reviewFingerprint>;
/** The card an idempotency key made, or null once the key is closed. */
export const resolvedCreate = z.strictObject({ card: card.nullable() });
export type ResolvedCreate = z.infer<typeof resolvedCreate>;

const agentModel = z.strictObject({
  model: z.string(),
  thinking: z.enum(["", ...thinkingLevels]),
});
const agentModels = z.strictObject(
  Object.fromEntries(agentPhases.map((phase) => [phase, agentModel])) as Record<
    AgentPhase,
    typeof agentModel
  >,
);
const cacheNames = Object.keys(sharedCaches) as [
  keyof typeof sharedCaches,
  ...(keyof typeof sharedCaches)[],
];

export const repoBoard = z
  .strictObject({
    id: z.string(),
    repo: z.string(),
    icon: z.enum(repoIcons),
    color: z.enum(
      Object.keys(repoColors) as [
        keyof typeof repoColors,
        ...(keyof typeof repoColors)[],
      ],
    ),
    remoteUrl: z.string(),
    autoReviewEnabled: z.boolean(),
    autoReviewEnabledAt: z.string().nullable(),
    limitsEnabled: z.boolean(),
    autoReviewConcurrency: z.number(),
    autoReviewMaxFiles: z.number(),
    autoReviewMaxPatchChars: z.number(),
    autoPickupEnabled: z.boolean(),
    pickupConcurrency: z.number(),
    pickupDailyLimit: z.number(),
    autoPickupStarts: z.number(),
    autoPickupNextAt: z.string().nullable(),
    autoPickupEnabledAt: z.string().nullable(),
    autoPickupError: z.string(),
    /** A board's choices plus the optional retry rung of its model ladder; see BoardAgentModels. */
    agentModels: agentModels.extend({ retry: agentModel.optional() }),
    pickupCostBudget: z.number().nullable(),
    runCostLimit: z.number().nullable(),
    runTimeoutMinutes: z.number(),
    cost24h: z.number(),
    autoPickupBudgetReached: z.boolean(),
    /** `local` merges into local main on Approve; `github-pr` opens a PR and waits for it to merge on GitHub. */
    integration: z.enum(["local", "github-pr"]),
    integrationError: z.string(),
    integrationWarning: z.string(),
    integrationSyncedAt: z.string().nullable(),
    integrationChosen: z.boolean(),
    githubMainProtected: z.boolean().nullable(),
    integrationNote: z.string(),
    pushMainAfterMerge: z.boolean(),
    autoMergeEnabled: z.boolean(),
    autoMergePausedSha: z.string(),
    /**
     * How PRs merge: what main's config on GitHub says (`.mergify.yml`, Trunk's merge queue), unless `mergeMethodChosen`.
     * Null when Topiary has not read it yet or could not read it; nothing merges until it can.
     */
    mergeMethod: z.enum(mergeMethods).nullable(),
    mergeMethodChosen: z.boolean(),
    autoPullRequestEnabled: z.boolean(),
    autoPullRequestEnabledAt: z.string().nullable(),
    sharedCaches: z.array(z.enum(cacheNames)),
    /** Days a card may sit in Review before the board marks it stale and the push digest lists it; 0 is off. */
    staleReviewDays: z.number(),
    /** Times the agent reviewer may send a card back to its implementer; its next request for changes goes to a person. */
    reviewerSendBackLimit: z.number(),
  })
  .meta({ id: "Board" });
export type RepoBoard = z.infer<typeof repoBoard>;
/** A board in the board list, with its lanes' counts and what is new on it. */
export const listedBoard = repoBoard.extend({
  cardCounts: z.partialRecord(
    z.enum([...cardStatus.options, "reviewWaiting"]),
    z.number(),
  ),
  newCards: z.number(),
  chatUnread: z.number(),
});
export type ListedBoard = z.infer<typeof listedBoard>;

const topiarySettings = z.strictObject({
  confirmRunStart: z.boolean(),
  notifyOnReview: z.boolean(),
  cardDetailsLayout: z.enum(["dialog", "side"]),
  theme: z.enum(themeNames),
  density: z.enum(["compact", "default", "cozy"]),
  showCardModels: z.boolean(),
  agentModels,
  /** Where run-finished and run-failed messages go, and whether they are plain JSON or Discord embeds; empty is off. */
  webhookUrl: z.string(),
  webhookFormat: z.enum(["json", "discord"]),
  telemetryEnabled: z.boolean(),
  maxActiveAgents: z.number(),
});
export type TopiarySettings = z.infer<typeof topiarySettings>;
/** Settings as the API serves them: whether telemetry can be turned on, and the machine's agent limit and count. */
export const settings = topiarySettings
  .extend({
    telemetryAvailable: z.boolean(),
    activeAgentsLimit: z.number(),
    activeAgents: z.number(),
  })
  .meta({ id: "Settings" });
export type Settings = z.infer<typeof settings>;

const updateCommit = z.strictObject({ sha: z.string(), subject: z.string() });
export type UpdateCommit = z.infer<typeof updateCommit>;
const updateChannel = z.enum(["release", "main"]);
export type UpdateChannel = z.infer<typeof updateChannel>;
const updateRelease = z.strictObject({ tag: z.string(), notes: z.string() });
export type UpdateRelease = z.infer<typeof updateRelease>;
/**
 * `channel`: what the server installs, the newest release tag (`release`) or every commit on origin/main (`main`).
 * `release`: on the release channel, the latest published GitHub release and its notes, until its build is installed.
 * `restart`: whether installing the pending commits restarts the server (and so waits for active runs).
 * `ui`: the commit the served UI was built from; it changes when a UI-only update is swapped in, so open pages reload.
 */
export const updateState = z.strictObject({
  channel: updateChannel,
  commits: z.array(updateCommit),
  release: updateRelease.nullable(),
  installing: z.boolean(),
  error: z.string().nullable(),
  restart: z.boolean(),
  ui: z.string().nullable(),
});
export type UpdateState = z.infer<typeof updateState>;
/** The server's identity, its agents, a restart drain and the cards it waits for, and its version and pending updates. */
export const serverStatus = z.strictObject({
  hostname: z.string(),
  activeAgentsLimit: z.number(),
  activeAgents: z.number(),
  draining: z.boolean(),
  activeRuns: z.number(),
  cards: z.array(
    z.strictObject({ id: z.string(), title: z.string(), repo: z.string() }),
  ),
  updates: updateState.nullable(),
  version: z.string(),
  commit: z.string().nullable(),
  date: z.string().nullable(),
});
export type ServerStatus = z.infer<typeof serverStatus>;

/** A file on a card. `messageId` is set when it was sent with a discussion message. */
export const attachment = z
  .strictObject({
    id: z.string(),
    cardId: z.string(),
    messageId: z.string().nullable(),
    name: z.string(),
    type: z.string(),
    size: z.number(),
    createdAt: z.string(),
    /** The card's run whose agent saved this file with `topiary attach`; null for files a person uploaded. */
    runId: z.string().nullable(),
  })
  .meta({ id: "Attachment" });
export type Attachment = z.infer<typeof attachment>;
/** A file uploaded for a card that does not exist yet; a create claims it by `id`. */
export const stagedUpload = z.strictObject({
  id: z.string(),
  name: z.string(),
  type: z.string(),
  size: z.number(),
});
export type StagedUpload = z.infer<typeof stagedUpload>;
export const discussionMessage = z.strictObject({
  id: z.string(),
  cardId: z.string(),
  role: z.enum(["user", "agent", "error"]),
  body: z.string(),
  createdAt: z.string(),
  attachments: z.array(attachment),
});
export type DiscussionMessage = z.infer<typeof discussionMessage>;
/** A card's Discuss chat, and whether the agent is replying. */
export const discussion = z.strictObject({
  messages: z.array(discussionMessage),
  pending: z.boolean(),
});
export type Discussion = z.infer<typeof discussion>;

/**
 * A board chat: a general agent session about one repo and its board. Pi keeps the conversation; Topiary keeps what to show.
 * `title` is the first line of the first message; `topic` is a few-word summary of it, empty until one is written.
 * `model` and `thinking` are this chat's Pi choice; "" leaves that flag to Pi's own default.
 * `unread` counts agent turns that finished while nobody was looking at the chat.
 */
export const chat = z
  .strictObject({
    id: z.string(),
    boardId: z.string(),
    title: z.string(),
    topic: z.string(),
    model: z.string(),
    thinking: agentModel.shape.thinking,
    unread: z.number(),
    createdAt: z.string(),
    updatedAt: z.string(),
  })
  .meta({ id: "Chat" });
export type Chat = z.infer<typeof chat>;
/** What an agent turn did, in order: reply text and the tools it ran. */
const chatPart = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("text"), text: z.string() }),
  z.strictObject({
    type: z.literal("tool"),
    id: z.string(),
    name: z.string(),
    input: z.string(),
    output: z.string(),
    status: z.enum(["running", "done", "error"]),
  }),
]);
export type ChatPart = z.infer<typeof chatPart>;
export const chatMessage = z
  .strictObject({
    id: z.string(),
    chatId: z.string(),
    role: z.enum(["user", "agent", "error"]),
    body: z.string(),
    parts: z.array(chatPart),
    createdAt: z.string(),
  })
  .meta({ id: "ChatMessage" });
export type ChatMessage = z.infer<typeof chatMessage>;
/** The agent turn in progress, or null. */
const chatLive = z
  .strictObject({ startedAt: z.string(), parts: z.array(chatPart) })
  .nullable();
export type ChatLive = z.infer<typeof chatLive>;
/** One server-sent event on a chat's stream: the live turn as it is written, each message once saved, and the chat when it changes. */
export const chatEvent = z
  .discriminatedUnion("type", [
    z.strictObject({ type: z.literal("live"), live: chatLive }),
    z.strictObject({ type: z.literal("message"), message: chatMessage }),
    z.strictObject({ type: z.literal("chat"), chat }),
  ])
  .meta({ id: "ChatEvent" });
export type ChatEvent = z.infer<typeof chatEvent>;
/** One chat with its saved messages and the reply being written. */
export const chatDetail = z.strictObject({
  chat,
  messages: z.array(chatMessage),
  live: chatLive,
});
export type ChatDetail = z.infer<typeof chatDetail>;
/** A view report's answer; `known` is false when the server no longer tracks this viewer, which then reconnects. */
export const chatViewed = z.strictObject({
  ok: z.literal(true),
  known: z.boolean(),
});
export type ChatViewed = z.infer<typeof chatViewed>;
/** Whether discarding an empty chat removed it; a chat with messages stays. */
export const chatDiscarded = z.strictObject({ discarded: z.boolean() });
export type ChatDiscarded = z.infer<typeof chatDiscarded>;

/** A reviewer finding: the contract Verdict's `findings` item (docs/contract/verdict.schema.json). */
const finding = z.strictObject({
  severity: z.enum(["blocker", "major", "minor"]),
  category: z.enum([
    "bug",
    "testing",
    "maintainability",
    "documentation",
    "security",
    "performance",
  ]),
  title: z.string(),
  why: z.string(),
  fix: z.string(),
  path: z.string(),
  line: z.number().optional(),
});

/**
 * `handoff` is what Topiary posts on the pull request it opens when the review leaves the card for a person on a
 * board with automatic pull requests; empty for jobs from before it was kept.
 */
export const autoReviewJob = z
  .strictObject({
    cardId: z.string(),
    runId: z.string(),
    state: z.enum([
      "running",
      "needs_human",
      "approved",
      "merged",
      "pull_request",
    ]),
    details: z.string(),
    fingerprint: z.string(),
    /** The run, tree and diff base the reviewer saw (`run:tree:base`); see the column comment. Empty for older reviews. */
    work: z.string(),
    startedAt: z.string(),
    finishedAt: z.string().nullable(),
    agent: z.string(),
    interruptions: z.number(),
    requeued: z.number(),
    changes: z.string(),
    handoff: z.string(),
    handoffPending: z.number(),
    /** JSON list of checks only a person can do, from an approve or needs_human verdict; empty when none. */
    humanChecks: z.string(),
    /** JSON list of the indexes into `humanChecks` a person has ticked for this run. */
    humanChecksTicked: z.string(),
    /** Goes up on every saved tick and whenever a review replaces the list, so a save sent for an older one is refused. */
    humanChecksRevision: z.number(),
    /** Goes up only when a re-review is queued, starts or finishes, so a client knows a list was replaced even when its checks read the same. */
    humanChecksGeneration: z.number(),
    /**
     * The context of the last verdict on this run, which a review that fails, or starts again, leaves alone: the changes
     * a request_changes verdict asked for (JSON, sent back or handed off; only `changes` counts as a send-back). Empty for
     * a run no verdict has judged.
     */
    requests: z.string(),
    /** JSON list of contract criteria the last verdict on this run checked (acceptance criteria, fix-list items, persona invariants); empty when it listed none. */
    criteria: z.string(),
    /** What the last verdict on this run said, and its reason; empty for a run no verdict has judged, and on older reviews whose record doesn't show which verdict they reached. */
    verdict: z.enum(["", "approve", "request_changes", "needs_human"]),
    verdictReason: z.string(),
    /** JSON `{ base, tree, text }`: the merge base, tree and card text a reviewer hand-off judged (see `AutoReview`); empty for every other outcome. */
    reviewedWork: z.string(),
    /** The run whose hand-off this row repeats for a later attempt, without an agent review; empty for a real review. */
    reusedFrom: z.string(),
    /** The merge base with main and the Git tree the last verdict on this run saw, so the next review can diff what changed since; empty otherwise. */
    reviewedBase: z.string(),
    approvedTree: z.string(),
    reviewedTree: z.string(),
    /** 1 when the reviewer stopped before a verdict and Topiary did not refuse the work itself; see `Board.reviewAgainJob`. */
    noVerdict: z.number(),
    /** JSON `StoppedReview` (server/board.ts): the review a person's Review again repeats, until the retry finishes or is cancelled; empty otherwise. */
    retry: z.string(),
    ...usageFields,
  })
  .meta({ id: "AutoReviewJob" });
export type AutoReviewJob = z.infer<typeof autoReviewJob>;
/** A card's agent review as its list serves it. */
export const autoReviewEntry = autoReviewJob
  .extend({
    /** True on the latest review when it stopped without a verdict and the work is unchanged since: Review again queues another. */
    reviewAgain: z.boolean(),
  })
  .meta({ id: "AutoReviewEntry" });
export type AutoReviewEntry = z.infer<typeof autoReviewEntry>;
/**
 * Where a card stands, as unconscious-development's contract TaskState (docs/contract/task-state.schema.json, which
 * tests/task-state.test.ts checks it against). See docs/contract/README.md for how Topiary fills each field.
 */
export const taskState = z
  .strictObject({
    contract: z.literal(1),
    key: z.string(),
    cardId: z.string(),
    status: z.enum([
      "triage",
      "ready",
      "running",
      "review",
      "done",
      "failed",
      "archived",
    ]),
    /** The agent reviewer's latest verdict, as a contract Verdict; null before the first. */
    verdict: z
      .strictObject({
        contract: z.literal(1),
        verdict: z.enum(["approve", "request_changes", "needs_human"]),
        reason: z.string(),
        criteria: z.array(
          z.strictObject({
            id: z.string(),
            verdict: z.enum(["met", "unmet", "needs-run", "after-deploy"]),
            evidence: z.string(),
          }),
        ),
        findings: z.array(finding),
      })
      .nullable(),
    /** The commit that brought the card into main, or null. */
    mergedSha: z.string().nullable(),
    /** The card's pull request, or null. */
    prUrl: z.string().nullable(),
    updatedAt: z.string(),
  })
  .meta({ id: "TaskState" });
export type TaskState = z.infer<typeof taskState>;
export const mergeFailure = z.strictObject({
  cardId: z.string(),
  files: z.array(z.string()),
  details: z.string(),
});
export type MergeFailure = z.infer<typeof mergeFailure>;
export const reviewComment = z
  .strictObject({
    id: z.string(),
    cardId: z.string(),
    runId: z.string(),
    fingerprint: z.string(),
    path: z.string(),
    line: z.number(),
    fileLine: z.number().nullable(),
    kind: z.enum(["add", "remove", "context"]),
    code: z.string(),
    body: z.string(),
    state: z.enum(["draft", "requested"]),
    createdAt: z.string(),
  })
  .meta({ id: "ReviewComment" });
export type ReviewComment = z.infer<typeof reviewComment>;
/** A card on the other end of a dependency edge, with enough to show and link it. */
const cardRef = z.strictObject({
  id: z.string(),
  title: z.string(),
  status: cardStatus,
});
export type CardRef = z.infer<typeof cardRef>;
export const dependencies = z.strictObject({
  dependsOn: z.array(cardRef),
  dependents: z.array(cardRef),
});
/** One line in a card's history, oldest first. `from`/`to` are set when the line is a status change. */
export const cardHistoryEntry = z.strictObject({
  at: z.string(),
  from: cardStatus.nullable(),
  to: cardStatus.nullable(),
  text: z.string(),
  detail: z.string().optional(),
  /**
   * What an agent review that sent the work back or handed it to a person asked for, decoded and redacted, blockers
   * first. A finding from before findings had a severity has only its path, optional line and why.
   */
  findings: z
    .array(
      finding.partial({
        severity: true,
        category: true,
        title: true,
        fix: true,
      }),
    )
    .optional(),
});
export type CardHistoryEntry = z.infer<typeof cardHistoryEntry>;
/** Advice shown before a Triage card moves to Ready (src/card-lint.ts). `quote` is the text that tripped the rule. */
const readyFlag = z.strictObject({
  rule: z.enum(["person-only", "no-acceptance", "wide"]),
  message: z.string(),
  quote: z.string().optional(),
});
export type ReadyFlag = z.infer<typeof readyFlag>;
export const readyCheck = z.strictObject({ flags: z.array(readyFlag) });

/**
 * A run's changes against main: every changed file, with its patch. `fingerprint` is what Approve and comments must
 * send back. Past a 2 MB display budget, the remaining files have a null `patch`; line comments can't go on them.
 */
export const reviewDiff = z.strictObject({
  fingerprint: z.string(),
  pullRequestHead,
  files: z.array(
    z.strictObject({ path: z.string(), patch: z.string().nullable() }),
  ),
});
export type ReviewDiff = z.infer<typeof reviewDiff>;
/**
 * What Topiary is doing while it pushes a card to GitHub: the current step and the output Git and the repository's
 * pre-push hooks printed so far. Kept per card after it finishes, so the board can show how the last push ended.
 */
export const pushProgress = z.strictObject({
  step: z.string(),
  log: z.array(z.string()),
  startedAt: z.string(),
  finishedAt: z.string().nullable(),
  error: z.string().nullable(),
});
export type PushProgress = z.infer<typeof pushProgress>;
/** Local main has commits origin/main lacks. `resettable` means they are only published card merges. */
const mainRecovery = z.strictObject({
  tip: z.string(),
  originMain: z.string(),
  recoveryBranch: z.string(),
  localCommits: z.number(),
  resettable: z.boolean(),
  reason: z.string(),
});
export type MainRecovery = z.infer<typeof mainRecovery>;
/** A Done card Topiary merged into local main, offered as "Publish as PR". `blocker` says why it cannot be published. */
const localMerge = z.strictObject({
  card,
  candidate: z.string(),
  commits: z.number(),
  blocker: z.string(),
});
export type LocalMerge = z.infer<typeof localMerge>;
export const localMerges = z.strictObject({
  cards: z.array(localMerge),
  main: mainRecovery.nullable(),
});
export type LocalMerges = z.infer<typeof localMerges>;
/** Local main after a reset, or after publishing a local merge: null once nothing needs recovering. */
export const mainState = z.strictObject({ main: mainRecovery.nullable() });
export type MainState = z.infer<typeof mainState>;
/** A published local merge: the card, and local main afterwards. */
export const published = mainState.extend({ card });
export type Published = z.infer<typeof published>;

/** One completed attempt. A shared Pi session is sliced to this attempt's clock. */
export const nurseryRun = run
  .pick({
    id: true,
    cardId: true,
    attempt: true,
    status: true,
    agent: true,
    startedAt: true,
    finishedAt: true,
    turns: true,
    turnsIncomplete: true,
    cost: true,
  })
  .extend({
    title: z.string(),
    boardId: z.string(),
    repo: z.string(),
    cardStatus,
    calls: z.number().nullable(),
    errors: z.number().nullable(),
    partial: z.boolean(),
    mentions: z.array(z.string()),
  });
export type NurseryRun = z.infer<typeof nurseryRun>;
export const nurseryTrail = z
  .array(
    z.strictObject({
      at: z.number(),
      tool: z.string(),
      preview: z.string(),
      durationMs: z.number().nullable(),
      mentions: z.array(z.string()),
      result: z.enum(["ok", "error", "unknown"]),
    }),
  )
  .nullable();
export type NurseryTrail = z.infer<typeof nurseryTrail>;

/**
 * One row of `GET /api/running`. `queued` rows have a null `startedAt`. `continues` says Topiary carries on with the card
 * by itself afterwards, so it is not waiting for you; only a PR draft written at Review, for the Approve dialog, has it
 * false.
 */
export const runningItem = z.strictObject({
  kind: z.enum(["run", "review", "draft", "pr"]),
  cardId: z.string(),
  boardId: z.string(),
  repo: z.string(),
  title: z.string(),
  startedAt: z.string().nullable(),
  tool: z.string(),
  queued: z.boolean(),
  continues: z.boolean(),
});
export type RunningItem = z.infer<typeof runningItem>;
const laneCard = card.pick({
  id: true,
  title: true,
  repo: true,
  blocked: true,
});

/** A recurring agent loop on the server's machine, as `server/loops.ts` judges it. */
const loopRow = z.strictObject({
  name: z.string(),
  kind: z.enum([
    "unknown",
    "failed",
    "down",
    "missed",
    "running",
    "queued",
    "ok",
    "never",
    "off",
  ]),
  /** `wrong` when it needs fixing, `you` when `also` counts answers it waits for. */
  tone: z.enum(["wrong", "you", "quiet"]),
  state: z.string(),
  /** What else to know: the other half's run or failure and what waits for you, or else when it runs next. */
  also: z.string(),
  /** Every half in full. */
  detail: z.array(z.string()),
});
export type LoopRow = z.infer<typeof loopRow>;
const loopsView = z.strictObject({
  rows: z.array(loopRow),
  /** Why there are no rows, or "". */
  note: z.string(),
});
export type LoopsView = z.infer<typeof loopsView>;

/** What one loop is and does, as `TOPIARY_LOOPS_COMMAND NAME` prints it (docs/server.md#loops). */
export const loopFacts = z.object({
  name: z.string(),
  about: z.string(),
  /** Its systemd calendar expression, in the server's time zone. */
  schedule: z.string(),
  zone: z.string(),
  paused: z.boolean(),
  /** The halves its off rule stopped, and whether they can be restarted. */
  stopped: z.array(z.string()),
  restarts: z.boolean(),
  /** Where you answer it, and when it ends by itself; "" when nothing says. */
  answers: z.string(),
  ends: z.string(),
  instructions: z.object({
    path: z.string(),
    text: z.string(),
    /** Sent back with an edit, so it can't overwrite a newer text. */
    hash: z.string(),
    /** The GitHub repository a save is pushed to, or "". */
    published: z.string(),
  }),
  /** The script that enforces its limits. */
  limits: z.object({ path: z.string(), text: z.string() }),
  /** Finished runs, newest first. */
  runs: z.array(
    z.object({ at: z.string(), half: z.string(), summary: z.string() }),
  ),
});
export const loopDetail = z.strictObject({
  ...loopFacts.shape,
  /** Its row on Today, when the list could be read. */
  row: loopRow.optional(),
});
export type LoopDetail = z.infer<typeof loopDetail>;

/** Every board's running view (`runningView` in shared/card-state.ts), for `topiary running` and the Herdr sidebar. */
export const runningView = z.strictObject({
  /** Only when the server has a TOPIARY_LOOPS_COMMAND. */
  loops: loopsView.optional(),
  active: z.array(runningItem),
  /** The cards waiting for you, trimmed to what a pane shows. */
  waiting: z.array(
    card.pick({
      id: true,
      title: true,
      repo: true,
      status: true,
      reviewWait: true,
      reviewAction: true,
      reviewSince: true,
      updatedAt: true,
      failureSummary: true,
      prState: true,
      prChecks: true,
    }),
  ),
  /** Ready and Triage cards in board order, trimmed to what a sidebar shows. */
  ready: z.array(laneCard),
  triage: z.array(laneCard),
  /** How many will start without you, by kind. */
  queued: z.strictObject({
    total: z.number(),
    runs: z.number(),
    reviews: z.number(),
    drafts: z.number(),
    prs: z.number(),
  }),
});

export type RunningView = z.infer<typeof runningView>;

/** One open pull request as gh lists it for the Pull requests page. Nested GitHub objects keep the fields gh sends. */
const repoPullRequest = z.strictObject({
  number: z.number(),
  title: z.string(),
  url: z.string(),
  headRefName: z.string(),
  /** The head commit the list shows; the merge button sends it back so a PR that moved since is not merged. */
  headRefOid: z.string(),
  isDraft: z.boolean(),
  updatedAt: z.string(),
  author: z.looseObject({ login: z.string().optional() }).nullable().optional(),
  createdAt: z.string().optional(),
  mergeable: z
    .enum(["MERGEABLE", "CONFLICTING", "UNKNOWN"])
    .nullable()
    .optional(),
  labels: z
    .array(z.looseObject({ name: z.string(), color: z.string().optional() }))
    .optional(),
  assignees: z.array(z.looseObject({ login: z.string() })).optional(),
  additions: z.number().optional(),
  deletions: z.number().optional(),
  reviewDecision: z.string().nullable().optional(),
  checks: z.string().nullable().optional(),
});
export type RepoPullRequest = z.infer<typeof repoPullRequest>;
/** A pull request on the Pull requests page, with the card it belongs to. */
export const listedPullRequest = repoPullRequest.extend({
  card: z
    .strictObject({
      id: z.string(),
      title: z.string(),
      status: cardStatus,
      prChecks: z.string().nullable(),
    })
    .nullable(),
});
export type ListedPullRequest = z.infer<typeof listedPullRequest>;

/**
 * How the repository's hooks went on the card's work when its run reached Review. "passed" names the commit whose
 * pre-push hook passed; Approve pushes exactly that commit without running the hook again. "unchecked" means Topiary
 * could not tell (no network, origin's branch moved), so Approve runs the hooks as before. A "failed" check names the
 * `hook` that refused: "commit" (pre-commit or commit-msg, nothing was committed) or "push". `sentBack` is set when
 * the refusal went back to the agent from here.
 */
const hookCheck = z.strictObject({
  state: z.enum(["queued", "running", "passed", "failed", "unchecked"]),
  candidate: z.string().nullable(),
  detail: z.string(),
  hook: z.enum(["commit", "push"]).optional(),
  sentBack: z.boolean().optional(),
});
export type HookCheck = z.infer<typeof hookCheck>;
const readinessProgress = z.strictObject({
  startedAt: z.number(),
  steps: z.array(z.strictObject({ at: z.number(), text: z.string() })),
});
export type ReadinessProgress = z.infer<typeof readinessProgress>;
/** The PR draft's progress so far and the hook check, for the Approve dialog. */
export const draftProgress = readinessProgress.extend({
  hooks: hookCheck.nullable(),
});
export type DraftProgress = z.infer<typeof draftProgress>;
/** The semantic-PR title rules a repository enforces (src/pr-title.ts). */
const semanticTitleRules = z.strictObject({
  types: z.array(z.string()),
  scopes: z.array(z.string()),
  requireScope: z.boolean(),
  source: z.string(),
  /** A `config/pr-title-policy.json`, whose checker reads the title as is and compares its one scope whole. */
  exactScope: z.boolean().optional(),
  /** Why the rules file is unusable, so the repository's check fails every title. */
  invalid: z.string().optional(),
});
export type SemanticTitleRules = z.infer<typeof semanticTitleRules>;
const pullRequestDraft = z.strictObject({
  title: z.string(),
  body: z.string(),
  /** "agent" when Pi drafted from the repository rules; "card" when the card text was used as is. */
  source: z.enum(["agent", "card"]),
  /** Why the agent draft could not be used, or why its title fails the semantic check; the operator fixes it. */
  problem: z.string(),
  templatePath: z.string().nullable(),
  semantic: semanticTitleRules.nullable(),
});
export type PullRequestDraft = z.infer<typeof pullRequestDraft>;
export const draftWithHooks = pullRequestDraft.extend({
  hooks: hookCheck.nullable(),
});
export type DraftWithHooks = z.infer<typeof draftWithHooks>;

/**
 * The Sandbox tab: what agents wrote in docs/lab/ on a repository's lab branches (server/sandbox.ts), without the texts.
 * Null when no lab branch has that folder.
 */
export const sandboxJournal = z
  .strictObject({
    /** The tab's name: the agents' own, or Sandbox. */
    name: z.string(),
    branches: z.array(
      z.strictObject({
        name: z.string(),
        message: z.string(),
        committedAt: z.string(),
        /** The first line of docs/lab/open.txt; `url` only when it is an http or https address. */
        open: z
          .strictObject({ text: z.string(), url: z.string().nullable() })
          .nullable(),
      }),
    ),
    /** Older branches exist that are not read. */
    moreBranches: z.boolean(),
    entries: z.array(
      z.strictObject({
        title: z.string(),
        branch: z.string(),
        /** Other branches with the same entry. */
        copies: z.array(z.string()),
        path: z.string(),
        changedAt: z.string(),
      }),
    ),
    /** Older entries exist that are not listed. */
    moreEntries: z.boolean(),
    skipped: z.array(
      z.strictObject({
        branch: z.string(),
        path: z.string(),
        reason: z.string(),
      }),
    ),
  })
  .nullable();
export type SandboxJournal = NonNullable<z.infer<typeof sandboxJournal>>;
