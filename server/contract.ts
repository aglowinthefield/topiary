// The API contract: every route's path parameters, request body and responses, keyed by method and path. The route
// table in server/index.ts gives each entry its handler (server/router.ts refuses a route missing from either side),
// server/openapi.ts turns this into docs/openapi.json, and tests/contract.test.ts calls every route and checks each
// answer against it. Every route can also answer an error status with `apiError`.
import { z } from "zod";
import type { BodyWhen } from "./router.js";
import {
  runStory,
  storyStepDetail,
} from "../shared/run-story.js";
import {
  boardSettings,
  boardSettingsRequest,
  cardEdit,
  cardIds,
  cardSelection,
  chatMessageRule,
  chatModel,
  chatView,
  closeReview,
  destructured,
  discussionMessage as discussionInput,
  fingerprint,
  humanCheck,
  logsAfterPattern,
  loopAction,
  maxSuggestedPath,
  newCard,
  newCardOnly,
  nonBlank,
  numberRule,
  pullNumber,
  pullRequestMerge,
  pullRequestDraft as pullRequestFields,
  repoPath,
  repositoryPath,
  resolveCreate,
  resolveCreateRequest,
  reviewComment as reviewCommentInput,
  rule,
  settingsPatch,
  statsDays,
  statusMove,
  utf16Limit,
} from "./schemas.js";
import { pushSubscription } from "./push.js";
import { rasterTypes } from "./chat-images.js";
import { pullRequestUrl } from "./github-url.js";
import { card, doctorCheck, run, stats } from "../shared/wire.js";
import {
  approvalState,
  attachment,
  autoReviewEntry,
  autoReviewJob,
  cardHistoryEntry,
  cardsSeen,
  chat,
  chatDetail,
  chatDiscarded,
  chatEvent,
  chatMessage,
  chatViewed,
  dependencies,
  discussion,
  discussionMessage,
  draftProgress,
  draftWithHooks,
  listedBoard,
  listedPullRequest,
  localMerges,
  logPage,
  mainState,
  mergeFailure,
  modelList,
  nurseryRun,
  loopDetail,
  nurseryTrail,
  ok,
  pullRequestMerged,
  published,
  pushKey,
  pushProgress,
  readyCheck,
  repoBoard,
  repositoryRoot,
  resolvedCreate,
  reviewComment,
  reviewDiff,
  reviewFingerprint,
  runningItem,
  runningView,
  sandboxJournal,
  serverStatus,
  settings,
  stagedUpload,
  taskState,
  updateState,
} from "../shared/api.js";

/** A path segment named by `:name` is an ID unless the route's params schema says otherwise. */
export const pathId = z.string().regex(/^[\w-]+$/);
/**
 * A response that is not JSON: the media types it can come as (the Content-Type without its charset), what decides
 * between them, and for a stream of server-sent events the schema of each event's JSON data.
 */
export type Media = {
  media: string[];
  description?: string;
  events?: z.ZodType;
};
export interface Endpoint {
  /** Path parameters that are not IDs; any other `:name` must match `[\w-]+`. */
  params?: Record<string, z.ZodType<unknown, string>>;
  /** The JSON request body, and when the route reads it (see BodyWhen; `always` unless set). */
  body?: z.ZodType;
  bodyWhen?: BodyWhen;
  /** Schemas the handler applies after its lookups: a GitHub board's pull request fields, say, or a new card's dependencies. */
  checks?: Record<string, z.ZodType>;
  /**
   * What a client must send for the call to succeed, when `body` checks less up front because the rest waits for a
   * lookup (`checks`, or a rule in the handler). docs/openapi.json documents this instead of `body`; the router still
   * checks `body` first and the handler the rest, so a missing board answers 404 before a bad field.
   */
  request?: z.ZodType;
  /** The query parameters the handler reads; an optional schema marks an optional parameter. Documentation only: handlers parse them. */
  query?: Record<string, z.ZodType>;
  /** The request body is a raw file: its name in `?name=`, its media type in Content-Type. */
  upload?: true;
  /** What each success status answers. */
  responses: Record<number, z.ZodType | Media>;
}

const fingerprintOnly = (message: string) =>
  z.object({ fingerprint: fingerprint(message) });
const reviewed = fingerprintOnly("Open the review diff before approving");
const prDraftReviewed = fingerprintOnly(
  "Work changed since review; refresh the diff before approving",
);
/** For a documented request: a field that may be anything but `true`, or one that must be left out. */
const notTrue = z
  .unknown()
  .optional()
  .meta({ not: { const: true } });
const absent = z.never().optional();
const fileName = z
  .string()
  .max(255)
  .meta({ ...nonBlank, description: `The file's name. ${utf16Limit(255)}` });

// As destructured() reads option bodies: null fails; non-object values and arrays supply no fields.
const optionsRequest = (object: z.ZodObject) =>
  z
    .union([object, z.string(), z.number(), z.boolean(), z.array(z.unknown())])
    .describe(
      "A string, number, boolean or array is treated as empty options.",
    );

const doctorOptions = destructured({
  checks: z
    .unknown()
    .optional()
    .describe(
      "Only recognized names among the first 50 array entries are counted. Other entries and non-array values are ignored.",
    ),
});

export const api = {
  // Prometheus metrics for the operator's own monitoring; off (404) unless TOPIARY_METRICS=1. See docs/metrics.md.
  "GET /metrics": {
    responses: {
      200: {
        media: ["text/plain; version=0.0.4"],
        description: "Prometheus text exposition format 0.0.4, in UTF-8.",
      },
    },
  },
  "GET /api/status": { responses: { 200: serverStatus } },
  "GET /api/push/key": { responses: { 200: pushKey } },
  "POST /api/push/subscriptions": {
    body: pushSubscription,
    responses: { 201: ok },
  },
  "DELETE /api/push/subscriptions": {
    body: z.object({ endpoint: z.string(rule("endpoint is required")) }),
    responses: { 200: ok },
  },
  "POST /api/update": { responses: { 202: updateState } },
  "GET /api/logs": {
    query: {
      after: z
        .string()
        .optional()
        .meta({
          pattern: logsAfterPattern,
          description: `Only entries after this sequence number; empty or absent for every entry. ${numberRule} A whole number of 309 or more digits works while Number() reads it as a finite number, up to and including Number.MAX_VALUE (about 1.8e308).`,
        }),
    },
    responses: { 200: logPage },
  },
  "GET /api/settings": { responses: { 200: settings } },
  "PATCH /api/settings": { body: settingsPatch, responses: { 200: settings } },
  "POST /api/telemetry/doctor": {
    body: doctorOptions,
    request: optionsRequest(doctorOptions.out),
    responses: { 202: ok },
  },
  "GET /api/doctor": { responses: { 200: z.array(doctorCheck) } },
  "GET /api/models": { responses: { 200: modelList } },
  "GET /api/path-suggestions": {
    query: {
      path: z
        .string()
        .max(maxSuggestedPath)
        .optional()
        .describe(
          `An absolute path or one starting with ~/; empty or relative suggests nothing. ${utf16Limit(maxSuggestedPath)}`,
        ),
    },
    responses: { 200: z.array(z.string()) },
  },
  "GET /api/repository-root": {
    query: {
      path: z.string().meta(repositoryPath),
    },
    responses: { 200: repositoryRoot },
  },
  "GET /api/boards": { responses: { 200: z.array(listedBoard) } },
  "POST /api/boards": { body: repoPath, responses: { 201: repoBoard } },
  "GET /api/cards": { responses: { 200: z.array(card) } },
  "GET /api/nursery": { responses: { 200: z.array(nurseryRun) } },
  "GET /api/nursery/:run": { responses: { 200: nurseryTrail } },
  "GET /api/running": { responses: { 200: z.array(runningItem) } },
  "GET /api/running/view": { responses: { 200: runningView } },
  "GET /api/loops/:loop": { responses: { 200: loopDetail } },
  "POST /api/loops/:loop": { body: loopAction, responses: { 200: loopDetail } },
  "GET /api/stats": {
    query: {
      days: z
        .string()
        .optional()
        .meta({
          pattern: statsDays,
          description: `Whole days from 1 to 3650, or all; 30 when absent. ${numberRule}`,
        }),
      repo: z
        .string()
        .optional()
        .describe("One board's repository; every visible board when absent."),
    },
    responses: { 200: stats },
  },
  "PATCH /api/boards/:board": { body: repoPath, responses: { 200: repoBoard } },
  "DELETE /api/boards/:board": { responses: { 200: ok } },
  "POST /api/boards/:board/pull-requests/:number/merge": {
    params: { number: pullNumber },
    body: pullRequestMerge,
    responses: { 200: pullRequestMerged },
  },
  "GET /api/boards/:board/pull-requests": {
    responses: { 200: z.array(listedPullRequest) },
  },
  "POST /api/boards/:board/auto-pickup/reset-limit": {
    responses: { 200: repoBoard },
  },
  "POST /api/boards/:board/sync": { responses: { 200: repoBoard } },
  "PATCH /api/boards/:board/settings": {
    body: boardSettings,
    request: boardSettingsRequest,
    responses: { 200: repoBoard },
  },
  "GET /api/runs/:run/story": { responses: { 200: runStory } },
  "GET /api/runs/:run/story/:step": {
    params: { step: pullNumber },
    responses: { 200: storyStepDetail },
  },
  "GET /api/boards/:board/sandbox": { responses: { 200: sandboxJournal } },
  "GET /api/boards/:board/sandbox/file": {
    query: {
      branch: z.string().describe("A lab branch the journal lists."),
      path: z
        .string()
        .describe(
          "A Markdown file or image under docs/lab/, read at the branch's current commit.",
        ),
    },
    responses: {
      200: {
        media: ["text/plain", ...rasterTypes],
        description: "The file's bytes: Markdown as text, or the image.",
      },
    },
  },
  "GET /api/boards/:board/local-merges": { responses: { 200: localMerges } },
  "POST /api/boards/:board/main/reset": {
    body: z.object({
      tip: z
        .string(rule("Confirm the local main commit to reset (tip)"))
        .regex(
          /^[a-f0-9]{40,64}$/,
          rule("Confirm the local main commit to reset (tip)"),
        ),
    }),
    responses: { 200: mainState },
  },
  "POST /api/boards/:board/cards-seen": {
    body: z.object({
      cardIds: cardIds("cardIds must list the loaded card ids").max(
        5000,
        rule("cardIds must list the loaded card ids"),
      ),
    }),
    responses: { 200: cardsSeen },
  },
  "GET /api/boards/:board/conflicts": {
    responses: { 200: z.array(mergeFailure) },
  },
  "POST /api/boards/:board/resolve-create": {
    body: resolveCreate,
    request: resolveCreateRequest,
    responses: { 200: resolvedCreate },
  },
  "POST /api/boards/:board/uploads": {
    upload: true,
    query: { name: fileName },
    responses: { 201: stagedUpload },
  },
  "GET /api/boards/:board/cards/:card/attachments": {
    responses: { 200: z.array(attachment) },
  },
  "POST /api/boards/:board/cards/:card/attachments": {
    upload: true,
    query: {
      name: fileName,
      run: z
        .string()
        .optional()
        .describe("The run whose agent saved the file (topiary attach)."),
    },
    responses: { 201: attachment },
  },
  "GET /api/boards/:board/cards/:card/attachments/:attachment": {
    responses: {
      200: {
        media: [...rasterTypes, "application/octet-stream"],
        description:
          "The file's bytes. The stored upload Content-Type selects the response, not the bytes: image/png, image/jpeg, image/gif and image/webp are served inline as stored; all other types download as application/octet-stream.",
      },
    },
  },
  "DELETE /api/boards/:board/cards/:card/attachments/:attachment": {
    responses: { 200: ok },
  },
  "DELETE /api/boards/:board/cards/:card/comments/:comment": {
    responses: { 200: ok },
  },
  "DELETE /api/boards/:board/cards/:card/dependencies/:dependency": {
    responses: { 200: card },
  },
  "POST /api/boards/:board/cards/archive": {
    body: cardSelection,
    responses: { 200: z.array(card) },
  },
  "POST /api/boards/:board/cards/unarchive": {
    body: cardSelection,
    responses: { 200: z.array(card) },
  },
  "POST /api/boards/:board/cards/purge-attachments": {
    body: cardSelection,
    responses: {
      200: z.array(
        z.strictObject({
          cardId: z.string(),
          files: z.number(),
          bytes: z.number(),
        }),
      ),
    },
  },
  "GET /api/boards/:board/chats/:chat/images/:hash": {
    params: { hash: z.string().regex(/^[a-f0-9]{64}$/) },
    responses: {
      200: {
        media: [...rasterTypes],
        description: "The image's bytes, as the type its contents show.",
      },
    },
  },
  "GET /api/boards/:board/chats": {
    responses: { 200: z.array(chat.extend({ pending: z.boolean() })) },
  },
  "POST /api/boards/:board/chats": {
    body: chatModel,
    request: optionsRequest(chatModel.out),
    responses: { 201: chat },
  },
  "GET /api/boards/:board/chats/:chat": {
    responses: { 200: chatDetail },
  },
  "DELETE /api/boards/:board/chats/:chat": { responses: { 200: ok } },
  "PATCH /api/boards/:board/chats/:chat": {
    body: chatModel,
    request: optionsRequest(chatModel.out),
    responses: { 200: chat },
  },
  "POST /api/boards/:board/chats/:chat/messages": {
    body: z.object({
      message: z
        .string(chatMessageRule)
        .max(16000, chatMessageRule)
        .refine((value) => value.trim() !== "", chatMessageRule)
        .meta(nonBlank),
    }),
    responses: { 202: chatMessage },
  },
  "POST /api/boards/:board/chats/:chat/discard": {
    responses: { 200: chatDiscarded },
  },
  "POST /api/boards/:board/chats/:chat/stop": { responses: { 200: ok } },
  "POST /api/boards/:board/chats/:chat/view": {
    body: chatView,
    responses: { 200: chatViewed },
  },
  "GET /api/boards/:board/chats/:chat/events": {
    query: {
      viewer: z
        .string()
        .regex(/^[\w-]{1,64}$/)
        .optional()
        .describe("This stream's view id, for read tracking."),
      looking: z
        .literal("1")
        .optional()
        .describe("1 when the operator is looking at the chat."),
    },
    responses: { 200: { media: ["text/event-stream"], events: chatEvent } },
  },
  // With ?key, the one card that key created, as a contract TaskState (docs/contract/), or 404 when no card has it.
  "GET /api/boards/:board/cards": {
    query: {
      key: z
        .string()
        .optional()
        .describe(
          "The idempotency key a card was created with. Answers that card's TaskState instead of the list, or 404 when no card on this board has the key.",
        ),
    },
    responses: { 200: z.union([z.array(card), taskState]) },
  },
  // 200 when the idempotency key already made a card on this board, which comes back unchanged.
  "POST /api/boards/:board/cards": {
    body: newCard,
    checks: { created: newCardOnly },
    request: newCard.extend({
      ...newCardOnly.shape,
      origin: newCard.shape.origin.describe(
        'Only "ui" selects UI origin; every other value selects API origin.',
      ),
    }),
    responses: { 200: card, 201: card },
  },
  "PATCH /api/boards/:board/cards/:card": {
    body: cardEdit,
    responses: { 200: card },
  },

  "GET /api/boards/:board/cards/:card/runs": {
    responses: { 200: z.array(run) },
  },
  "GET /api/boards/:board/cards/:card/auto-review": {
    responses: { 200: z.array(autoReviewEntry) },
  },
  // Review again: queues another agent review of a run whose review stopped without a verdict.
  "POST /api/boards/:board/cards/:card/review-again": {
    responses: { 202: card },
  },
  "POST /api/boards/:board/cards/:card/human-checks": {
    body: humanCheck,
    responses: { 200: autoReviewJob },
  },
  "GET /api/boards/:board/cards/:card/history": {
    responses: { 200: z.array(cardHistoryEntry) },
  },
  "GET /api/boards/:board/cards/:card/push-progress": {
    responses: { 200: pushProgress.nullable() },
  },
  "GET /api/boards/:board/cards/:card/approval": {
    responses: { 200: approvalState },
  },
  // With ?fingerprint, only the fingerprint.
  "GET /api/boards/:board/cards/:card/review": {
    query: {
      fingerprint: z
        .string()
        .optional()
        .describe("Present (any value) to leave the diff out."),
    },
    responses: {
      200: z.union([reviewDiff, reviewFingerprint]),
    },
  },
  "GET /api/boards/:board/cards/:card/ready-check": {
    responses: { 200: readyCheck },
  },
  "GET /api/boards/:board/cards/:card/dependencies": {
    responses: { 200: dependencies },
  },
  "POST /api/boards/:board/cards/:card/dependencies": {
    body: z.object({
      dependsOn: z
        .string(rule("dependsOn must be a card ID"))
        .regex(/^[\w-]+$/, rule("dependsOn must be a card ID"))
        .describe(
          "Another card on this board, not this card itself and not one that already depends on it.",
        ),
    }),
    responses: { 200: card },
  },
  "GET /api/boards/:board/cards/:card/discussion": {
    responses: { 200: discussion },
  },
  "POST /api/boards/:board/cards/:card/discussion": {
    body: discussionInput,
    responses: { 202: discussionMessage },
  },
  "GET /api/boards/:board/cards/:card/comments": {
    responses: { 200: z.array(reviewComment) },
  },
  "POST /api/boards/:board/cards/:card/comments": {
    body: reviewCommentInput,
    responses: { 201: reviewComment },
  },
  "POST /api/boards/:board/cards/:card/request-changes": {
    body: fingerprintOnly("Open the review diff before requesting changes"),
    responses: { 200: z.array(reviewComment) },
  },
  "DELETE /api/boards/:board/cards/:card/conflict": { responses: { 200: ok } },
  // The new run, or `queued` during a restart drain.
  "POST /api/boards/:board/cards/:card/start": {
    responses: {
      202: z.union([
        run,
        z.strictObject({ queued: z.literal(true), cardId: z.string() }),
      ]),
    },
  },
  "DELETE /api/boards/:board/cards/:card/start": {
    responses: { 200: z.strictObject({ cancelled: z.boolean() }) },
  },
  "GET /api/boards/:board/cards/:card/pr-draft": {
    responses: { 200: draftProgress },
  },
  "POST /api/boards/:board/cards/:card/pr-draft": {
    body: destructured({}),
    checks: { github: prDraftReviewed },
    request: prDraftReviewed,
    responses: { 200: draftWithHooks },
  },
  "POST /api/boards/:board/cards/:card/approve": {
    body: z.object({
      fingerprint: z.unknown().optional(),
      title: z.unknown().optional(),
      body: z.unknown().optional(),
      agentApproved: z.unknown().optional(),
    }),
    checks: { pullRequest: pullRequestFields, review: reviewed },
    // As approveRequest in server/schemas.ts reads it. A GitHub board refuses agentApproved after its lookups, as its
    // cards merge through pull requests, so the document offers it on local boards only.
    request: z.union([
      z.looseObject({ agentApproved: z.literal(true) }).meta({
        title: "agent-approved",
        description:
          "Local boards only: approves the work the agent reviewer approved, without a diff the person opened. Other fields are ignored.",
      }),
      z.looseObject({ ...reviewed.shape, agentApproved: notTrue }).meta({
        title: "reviewed diff on a local board",
        description:
          "Local boards only: approves the diff the person opened, named by its fingerprint. A title or body is ignored.",
      }),
      z
        .looseObject({
          ...reviewed.shape,
          agentApproved: notTrue,
          title: absent,
          body: absent,
        })
        .meta({
          title: "reviewed diff on a GitHub board",
          description:
            "GitHub boards only: approves the diff the person opened, named by its fingerprint. The pull request uses the draft Topiary prepared.",
        }),
      z
        .looseObject({
          ...reviewed.shape,
          ...pullRequestFields.shape,
          agentApproved: notTrue,
        })
        .meta({
          title: "reviewed diff with pull request text",
          description:
            "GitHub boards only: the pull request's own title and body, sent together.",
        }),
    ]),
    responses: { 200: card },
  },
  "POST /api/boards/:board/cards/:card/create-plan": {
    responses: { 201: card },
  },
  "POST /api/boards/:board/cards/:card/accept-findings": {
    body: fingerprintOnly("Open the review before accepting findings"),
    responses: { 200: card },
  },
  "POST /api/boards/:board/cards/:card/publish": {
    responses: { 200: published },
  },
  "PUT /api/boards/:board/cards/:card/pull-request": {
    body: z.object({
      url: z
        .string(
          rule(
            "url must be a pull request link, or empty to use the topiary/<card> branch",
          ),
        )
        .meta({
          // Empty once trimmed, or a pull request link with the whitespace trim() removes around it.
          pattern: `^\\s*(?:${pullRequestUrl.source.slice(1, -1)}\\s*)?$`,
          description:
            "Empty to use the topiary/<card> branch, or a link like https://github.com/OWNER/REPO/pull/NUMBER to a pull request in this board's GitHub repository. Not for a Done card.",
        }),
    }),
    responses: { 200: card },
  },
  "POST /api/boards/:board/cards/:card/withdraw": { responses: { 200: card } },
  "POST /api/boards/:board/cards/:card/resolve": {
    body: z.object({
      acknowledged: z.literal(
        true,
        rule("Confirm that you inspected the interrupted worktree"),
      ),
    }),
    responses: { 200: card },
  },
  "POST /api/boards/:board/cards/:card/close": {
    body: closeReview,
    bodyWhen: "ifPresent",
    responses: { 200: card },
  },
  // With `withDependencies` (to Ready), every card that moved, this one first.
  "POST /api/boards/:board/cards/:card/status": {
    body: statusMove,
    request: statusMove.extend({
      withDependencies: statusMove.shape.withDependencies.describe(
        "Only true requests moving dependencies when moving to Ready without from. Other values are ignored.",
      ),
    }),
    responses: { 200: z.union([card, z.array(card)]) },
  },
  "POST /api/boards/:board/cards/:card/stop": { responses: { 202: ok } },
} satisfies Record<string, Endpoint>;
