// Request schemas for the API routes in server/contract.ts. They describe the wire: field types, enums, patterns, ranges and
// structure, each with the message the hand-written check before it gave. Rules that read the board (a GitHub remote
// for pull-request mode, say) stay in Board, which also repeats the static checks for its other callers.
// Zod stays on the server: shared/ and src/ are bundled for the browser, so these live here, not beside the
// validators in shared/agent-models.ts and shared/shared-caches.ts.
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { z } from "zod";
import { agentPhases, modelPattern, thinkingLevels } from "../shared/agent-models.js";
import { mergeMethods } from "../shared/merge-method.js";
import { runTimeoutMinutes } from "../shared/run-limits.js";
import { sharedCaches } from "../shared/shared-caches.js";
import { repoColors, repoIcons } from "../src/repo-appearance.js";
import { maxStaleReviewDays } from "../src/stale-review.js";
import { messageLimit, reviewerSendBackLimit } from "../shared/card-state.js";
import { themeNames } from "../src/themes.js";
import { cardPriority, cardSource, closeReasons } from "./board.js";
import { isWebhookUrl, webhookUrlRule } from "./webhook.js";
import { maxMachineAgents } from "./repo-limits.js";

export const rule = (error: string) => ({ error });
/** The description of a length the server measures with `.length`, where JSON Schema's maxLength counts code points. */
export const utf16Limit = (units: number) => `At most ${units} UTF-16 code units: a character outside the Basic Multilingual Plane, such as most emoji, counts as 2.`;
/**
 * docs/openapi.json's pattern for text with something besides whitespace. JavaScript's `\s` is exactly what `trim()`
 * removes, so it states the `trim() !== ""` refines below, which keep their own issue codes, in a form JSON Schema reads.
 */
export const nonBlank = { pattern: "\\S" };
export const fingerprint = (message: string) => z.string(rule(message)).regex(/^[a-f0-9]{64}$/, rule(message));
export const cardIds = (message: string) => z.array(z.string(rule(message)), rule(message));
/** The cards a bulk action (archive, unarchive, purge attachments) applies to. Board checks the count (`selectedCards`). */
export const cardSelection = z.object({
  cardIds: cardIds("cardIds must be an array of card IDs").meta({ minItems: 1, description: "1 to 500 card IDs; an ID listed twice counts once." }),
});
export const pullNumber = z.string().regex(/^\d{1,9}$/).transform(Number);
const mergeShownRule = rule("Send the pull request URL, merge method, and head commit the merge button showed");
/** The merge button's request: what it showed, so a PR or setting that changed since is refused, not merged. */
export const pullRequestMerge = z.object({ url: z.string(mergeShownRule), method: z.enum(mergeMethods, mergeShownRule), head: z.string(mergeShownRule).regex(/^[0-9a-f]{40}$/, mergeShownRule) });
/**
 * A repository's root folder. `rootedPath` checks its form; the handler then resolves it and checks it on disk
 * (`repoRoot` in server/index.ts). The pattern accepts the rooted forms of every platform, trimmed: ~ alone, ~/ or ~\
 * and a path, a leading / or \, or a drive letter.
 */
export const repositoryPath = {
  pattern: "^\\s*(?:~\\s*|~[\\\\/][\\s\\S]*|[\\\\/][\\s\\S]*|[A-Za-z]:[\\\\/][\\s\\S]*)$",
  description: "~ for the home folder, a path starting with ~/, or an absolute path; a drive path such as C:\\code or one starting with \\ only on a Windows server. Once trimmed and resolved, it must be the top folder of a Git repository, not a folder inside one.",
};
/** A repository path as typed, trimmed and with a leading ~ expanded: the static part of the check, before the disk. */
export function rootedPath(value: unknown): { input: string; path: string } {
  if (typeof value !== "string" || !value.trim()) throw new Error("Repository path is required");
  const input = value.trim();
  const path = input === "~" ? homedir() : /^~[\\/]/.test(input) ? join(homedir(), input.slice(2)) : input;
  if (!isAbsolute(path)) throw new Error("Repository path must be absolute or start with ~/");
  return { input, path };
}
export const repoPath = z.object({
  repo: z.string(rule("Repository path is required")).refine(value => value.trim() !== "", rule("Repository path is required"))
    .meta(repositoryPath),
});
/**
 * A body read by destructuring the fields it names, as these routes always did: any JSON value but null reads as
 * having none of them, so an array or a number is accepted as no options. Other keys pass through unchecked.
 */
export const destructured = <S extends z.core.$ZodLooseShape>(shape: S) =>
  z.preprocess(value => value !== null && (typeof value !== "object" || Array.isArray(value)) ? {} : value, z.looseObject(shape));

/**
 * One model choice: chats, and each phase of the global and board settings. The server trims it, then takes it empty
 * or as a `modelPattern` of at most 200 characters. The document's pattern says the same of the untrimmed text; it
 * replaces the 200-character limit, which applies after the trim.
 */
const paddedModel = "^\\s*(?:[A-Za-z0-9._:/][A-Za-z0-9._:/-]{0,199}\\s*)?$";
const modelName = (label: string) => {
  const message = rule(`${label}.model must be a Pi model pattern such as anthropic/claude-sonnet-4-5 (maximum 200 characters, no spaces)`);
  return z.string(message).trim().max(200, message).refine(value => !value || modelPattern.test(value), message).meta({ pattern: paddedModel, maxLength: undefined });
};
const thinkingLevel = (label: string) => z.enum(["", ...thinkingLevels], rule(`${label}.thinking must be empty or one of ${thinkingLevels.join(", ")}`));
const agentModel = (label: string) => z.strictObject({ model: modelName(label).optional(), thinking: thinkingLevel(label).optional() }, rule(`${label} must be an object with model and thinking`));
const phaseModels = Object.fromEntries(agentPhases.map(phase => [phase, agentModel(`agentModels.${phase}`).optional()])) as Record<(typeof agentPhases)[number], z.ZodOptional<ReturnType<typeof agentModel>>>;
const agentModelsRule = { error: (issue: z.core.$ZodRawIssue) => issue.code === "unrecognized_keys" ? `Unknown agent phase: ${issue.keys[0]}` : "agentModels must be an object" };
/** Global settings: a model choice per phase; a missing phase or field inherits. */
const agentModels = z.strictObject(phaseModels, agentModelsRule);
/** A board's choices, plus the optional retry rung of its model ladder. */
const boardAgentModels = z.strictObject({ ...phaseModels, retry: agentModel("agentModels.retry").optional() }, agentModelsRule);
export const chatModel = destructured({ model: modelName("chat").optional(), thinking: thinkingLevel("chat").optional() });

const cardText = rule("Title and description are required");
export const cardFields = z.object({ title: z.string(cardText).max(200, cardText).trim().min(1, cardText).meta(nonBlank), body: z.string(cardText).max(16000, cardText), priority: cardPriority.optional() });
/** A change sent with `from: "triage"` applies only while the card is still in Triage; see Board's Expected. */
const expected = { from: z.literal("triage", rule("from must be triage")).optional() };
/** A status move. The expected state is checked before the status, as the hand-written check did. */
export const statusMove = z.object({ ...expected, status: z.enum(["triage", "ready", "done"], rule("Status must be triage, ready, or done")), withDependencies: z.unknown().optional() });
const checkedRule = rule("checked must hold the title and body you checked");
/** An edit to a card. `checked` is the title and body the edit was based on; see Board.updateCard. */
export const cardEdit = cardFields.extend({ ...expected, checked: z.object({ title: z.string(checkedRule), body: z.string(checkedRule) }, checkedRule).optional() });
const keyRule = rule("Idempotency key must be 1 to 200 characters"), dependsOnRule = rule("dependsOn must be an array of card IDs");
const uploadsRule = rule("uploads must be an array of upload IDs");
const idempotencyKeyValue = z.string(keyRule).max(200, keyRule).refine(value => value.trim() !== "", keyRule).meta(nonBlank);
const idempotencyKey = idempotencyKeyValue.nullish();
/** A new card. Its dependencies, Triage choice and uploads are checked only once the idempotency key is known to be new, so a replay still returns the card. */
export const newCard = cardFields.extend({
  // Board also counts it in UTF-16 code units (`checkIdempotencyKey`).
  idempotencyKey: idempotencyKey.describe(utf16Limit(200)),
  dependsOn: z.unknown().optional(),
  triage: z.unknown().optional(),
  uploads: z.unknown().optional(),
  source: cardSource,
  origin: z.unknown().optional(),
});
/** Settling a create whose reply was lost: the create's idempotency key, which the handler requires. */
export const resolveCreate = destructured({ idempotencyKey });
/** What resolve-create needs to succeed: the key the handler requires. */
export const resolveCreateRequest = z.object({ idempotencyKey: idempotencyKeyValue });
export const newCardOnly = z.object({
  triage: z.boolean(rule("triage must be true or false")).optional(),
  // StagedUploads.take refuses a repeat (`distinctUploads`).
  uploads: z.array(z.string(uploadsRule), uploadsRule).max(50, uploadsRule)
    .meta({ uniqueItems: true, description: "Upload IDs from POST /api/boards/{board}/uploads, each once. A create whose idempotency key already made a card returns that card without reading them." }).nullish(),
  dependsOn: z.array(z.string(dependsOnRule).regex(/^[\w-]+$/, dependsOnRule), dependsOnRule).max(50, dependsOnRule).nullish(),
});

const agentsRule = rule(`Agents at once must be 0 (automatic) or from 1 to ${maxMachineAgents}`);
const webhookRule = rule(`webhookUrl must be empty or ${webhookUrlRule}`);
const settingsFields = z.object({
  confirmRunStart: z.boolean(rule("confirmRunStart must be a boolean")).optional(),
  notifyOnReview: z.boolean(rule("notifyOnReview must be a boolean")).optional(),
  cardDetailsLayout: z.enum(["dialog", "side"], rule("cardDetailsLayout must be dialog or side")).optional(),
  theme: z.enum(themeNames, rule(`theme must be one of: ${themeNames.join(", ")}`)).optional(),
  density: z.enum(["compact", "default", "cozy"], rule("density must be compact, default, or cozy")).optional(),
  webhookUrl: z.string(webhookRule).refine(value => value === "" || isWebhookUrl(value), webhookRule).optional().describe(`Empty, or ${webhookUrlRule}.`),
  webhookFormat: z.enum(["json", "discord"], rule("webhookFormat must be json or discord")).optional(),
  showCardModels: z.boolean(rule("showCardModels must be a boolean")).optional(),
  telemetryEnabled: z.boolean(rule("telemetryEnabled must be a boolean")).optional().describe("true needs TOPIARY_TELEMETRY_ENDPOINT set on the server."),
  maxActiveAgents: z.int(rule("maxActiveAgents must be an integer, 0 for automatic")).min(0, agentsRule).max(maxMachineAgents, agentsRule).optional(),
  agentModels: agentModels.optional(),
});
/** At least one known setting: unknown keys are dropped before the count, so the document asks for one of the known keys. */
export const settingsPatch = settingsFields.refine(input => Object.keys(input).length > 0, rule("Specify a setting to update"))
  .meta({ anyOf: Object.keys(settingsFields.shape).map(key => ({ required: [key] })) });

const pickupRule = rule("Specify any of a boolean autoPickupEnabled, an integer pickupConcurrency, an integer pickupDailyLimit and a pickupCostBudget (USD or null for off)");
const pickupLimitKeys = ["pickupConcurrency", "pickupDailyLimit", "pickupCostBudget"];
const diffLimitRule = rule("Update autoReviewMaxFiles and autoReviewMaxPatchChars as integers (0 for no limit), separately from other board settings");
const alone = (setting: string, type: string) => rule(`Update ${setting} as ${type}, separately from other board settings`);
const mergeMethodRule = rule(`Update mergeMethod as one of ${mergeMethods.join(", ")}, or null to detect it from main, separately from other board settings`);
const appearanceRule = { error: (issue: z.core.$ZodRawIssue) => typeof issue.input === "string" ? "Invalid repository icon or color" : "Specify icon and color together" };
const cacheNames = Object.keys(sharedCaches) as [keyof typeof sharedCaches, ...(keyof typeof sharedCaches)[]];
const staleRule = rule(`Stale review days must be a whole number from 0 (off) to ${maxStaleReviewDays}`);
const sendBackRule = rule(`Reviewer send-back limit must be a whole number from ${reviewerSendBackLimit.min} to ${reviewerSendBackLimit.max}`);
const concurrencyRule = rule("Auto-pickup concurrency must be between 1 and 4"), dailyLimitRule = rule("Auto-pickup daily start limit must be 0 (no limit) or between 1 and 99");
const timeoutRule = rule(`Run time limit must be a whole number of minutes from ${runTimeoutMinutes.min} to ${runTimeoutMinutes.max}`), costLimitRule = rule("Per-run cost limit must be off or between $0.01 and $10,000");
const budgetRule = rule("Auto-pickup daily cost budget must be off or between $0.01 and $10,000"), reviewConcurrencyRule = rule("Agent review concurrency must be between 1 and 4");
const diffLimit = (name: string, max: number) => z.int(diffLimitRule).min(0, rule(`${name} must be 0 (no limit) or at most ${max}`)).max(max, rule(`${name} must be 0 (no limit) or at most ${max}`));
/**
 * Board settings arrive one group per request. The first group the request names, in this order, decides: its keys
 * may not be mixed with others (except the removed verificationCommand, which older clients send with
 * autoReviewEnabled), its required keys must all be present, and its own check must pass.
 */
const settingGroups = [
  // First, so a request mixing run limits with any other group writes nothing. Board checks the values.
  { name: "runLimits", keys: ["runTimeoutMinutes", "runCostLimit"], mixed: "Update runTimeoutMinutes (minutes) and runCostLimit (USD or null for off) separately from other board settings" },
  { name: "appearance", keys: ["icon", "color"], required: ["icon", "color"], mixed: "Update appearance separately from other board settings", missing: "Specify icon and color together" },
  { name: "agentModels", keys: ["agentModels"], mixed: "Update agentModels separately from other board settings" },
  { name: "integration", keys: ["integration"], mixed: "Update integration separately from other board settings" },
  { name: "remoteUrl", keys: ["remoteUrl"], mixed: alone("remoteUrl", "a string").error },
  // A limit change sends only that limit, so a stale toggle cannot restart pickup that paused itself. Older clients
  // resent the toggle they last polled with every limit, so the toggle travels with limits only when the caller marks
  // it as meant (`bakery-cli pickup on|off --limit`).
  { name: "pickup", keys: ["autoPickupEnabled", "autoPickupToggle", ...pickupLimitKeys], mixed: "Update auto-pickup separately from other board settings",
    check: input => "autoPickupEnabled" in input && pickupLimitKeys.some(key => key in input) && (input as { autoPickupToggle?: unknown }).autoPickupToggle !== true
      ? { field: "autoPickupToggle", message: "Send autoPickupEnabled on its own, or with autoPickupToggle: true to change limits with the toggle; a limit change alone leaves pickup on or off" } : undefined },
  { name: "sharedCaches", keys: ["sharedCaches"], mixed: "Update sharedCaches separately from other board settings" },
  { name: "pushMainAfterMerge", keys: ["pushMainAfterMerge"], mixed: alone("pushMainAfterMerge", "a boolean").error },
  { name: "autoPullRequest", keys: ["autoPullRequestEnabled"], mixed: alone("autoPullRequestEnabled", "a boolean").error },
  { name: "autoMerge", keys: ["autoMergeEnabled"], mixed: alone("autoMergeEnabled", "a boolean").error },
  { name: "mergeMethod", keys: ["mergeMethod"], mixed: mergeMethodRule.error },
  { name: "diffLimits", keys: ["autoReviewMaxFiles", "autoReviewMaxPatchChars"], mixed: diffLimitRule.error },
  { name: "staleReviewDays", keys: ["staleReviewDays"], mixed: "Update staleReviewDays separately from other board settings" },
  { name: "reviewerSendBackLimit", keys: ["reviewerSendBackLimit"], mixed: "Update reviewerSendBackLimit separately from other board settings" },
  { name: "limits", keys: ["limitsEnabled"], mixed: alone("limitsEnabled", "a boolean").error },
  { name: "autoReviewConcurrency", keys: ["autoReviewConcurrency"], mixed: alone("autoReviewConcurrency", "an integer from 1 to 4").error },
  { name: "autoReview", keys: ["autoReviewEnabled", "verificationCommand"], mixed: alone("autoReviewEnabled", "a boolean").error },
] as const satisfies SettingRule[];
interface SettingRule { name: string; keys: readonly string[]; required?: readonly string[]; mixed?: string; missing?: string; check?: (input: object) => { field: string; message: string } | undefined }
type SettingGroup = (typeof settingGroups)[number];
const groupOf = (input: object): SettingGroup | undefined =>
  // verificationCommand alone names no group: it only rides along with autoReviewEnabled.
  settingGroups.find(group => group.keys.some(key => key in input && key !== "verificationCommand"));
/** Which group of board settings a checked request updates. */
export const boardSettingGroup = (input: object): SettingGroup["name"] => groupOf(input)!.name;

/**
 * The group check reads the request's own keys before any field is parsed, so a mix is refused even when a value in
 * the other group is also invalid, and a key Zod would drop (an own `__proto__`) still counts.
 */
const oneSettingGroup = (input: unknown, ctx: z.RefinementCtx) => {
  // A value that is not an object fails the object schema below.
  if (input === null || typeof input !== "object") return;
  // Checked before any group, so the marker never rides along with another setting and is silently dropped.
  if ("autoPickupToggle" in input && (input.autoPickupToggle !== true || !("autoPickupEnabled" in input))) {
    ctx.addIssue({ code: "custom", message: "autoPickupToggle must be true and sent with autoPickupEnabled", path: ["autoPickupToggle"] }); return;
  }
  const keys = Object.keys(input), group: SettingRule | undefined = groupOf(input);
  if (!group) { ctx.addIssue({ code: "custom", message: `Unknown board setting: ${keys.join(", ") || "none given"}`, path: keys.slice(0, 1) }); return; }
  const stray = group.mixed === undefined ? undefined : keys.find(key => !group.keys.includes(key));
  if (stray !== undefined) { ctx.addIssue({ code: "custom", message: group.mixed, path: [stray] }); return; }
  const missing = group.required?.find(key => !(key in input));
  if (missing !== undefined) { ctx.addIssue({ code: "custom", message: group.missing, path: [missing] }); return; }
  const refused = group.check?.(input);
  if (refused) ctx.addIssue({ code: "custom", message: refused.message, path: [refused.field] });
};
const boardSettingFields = z.looseObject({
  runTimeoutMinutes: z.int(timeoutRule).min(runTimeoutMinutes.min, timeoutRule).max(runTimeoutMinutes.max, timeoutRule).optional(),
  runCostLimit: z.number(costLimitRule).min(0.01, costLimitRule).max(10_000, costLimitRule).nullable().optional(),
  icon: z.enum(repoIcons, appearanceRule).optional(),
  color: z.enum(Object.keys(repoColors) as [keyof typeof repoColors, ...(keyof typeof repoColors)[]], appearanceRule).optional(),
  agentModels: boardAgentModels.optional(),
  integration: z.enum(["local", "github-pr"], rule("Integration must be local or github-pr")).optional().describe("github-pr needs the board's remote to be a https://github.com/OWNER/REPO link."),
  // Board checks it (`remoteLink`); the pattern holds its scheme and trimmed length, at most 500 for http: and https:.
  remoteUrl: z.string(alone("remoteUrl", "a string")).meta({
    pattern: "^\\s*(?:(?:[Hh][Tt][Tt][Pp]:[\\s\\S]{0,494}|[Hh][Tt][Tt][Pp][Ss]:[\\s\\S]{0,493})\\S\\s*)?$",
    description: "Empty, or an http:// or https:// URL of at most 500 UTF-16 code units once trimmed, as the WHATWG URL parser reads it. The pattern gives the usual spelling; the server also takes what that parser reads as http: or https:, such as a tab or newline inside the scheme or a control character before it. On a board that integrates through GitHub pull requests it must stay a https://github.com/OWNER/REPO link.",
  }).optional(),
  autoPickupEnabled: z.boolean(pickupRule).optional(),
  pickupConcurrency: z.int(pickupRule).min(1, concurrencyRule).max(4, concurrencyRule).optional(),
  pickupDailyLimit: z.int(pickupRule).min(0, dailyLimitRule).max(99, dailyLimitRule).optional(),
  pickupCostBudget: z.number(pickupRule).min(0.01, budgetRule).max(10_000, budgetRule).nullable().optional(),
  sharedCaches: z.array(z.enum(cacheNames, { error: issue => `Unknown shared cache ${JSON.stringify(issue.input)}; known caches are ${cacheNames.join(", ")}` }), rule("sharedCaches must be an array of cache names")).optional(),
  pushMainAfterMerge: z.boolean(alone("pushMainAfterMerge", "a boolean")).optional(),
  autoPullRequestEnabled: z.boolean(alone("autoPullRequestEnabled", "a boolean")).optional().describe("true needs a board that integrates through GitHub pull requests."),
  autoMergeEnabled: z.boolean(alone("autoMergeEnabled", "a boolean")).optional(),
  mergeMethod: z.enum(mergeMethods, mergeMethodRule).nullable().optional(),
  autoReviewMaxFiles: diffLimit("Auto-review file limit", 100_000).optional(),
  autoReviewMaxPatchChars: diffLimit("Auto-review patch size limit", 1_000_000_000).optional(),
  staleReviewDays: z.int(staleRule).min(0, staleRule).max(maxStaleReviewDays, staleRule).optional(),
  reviewerSendBackLimit: z.int(sendBackRule).min(reviewerSendBackLimit.min, sendBackRule).max(reviewerSendBackLimit.max, sendBackRule).optional(),
  limitsEnabled: z.boolean(alone("limitsEnabled", "a boolean")).optional(),
  autoReviewConcurrency: z.int(alone("autoReviewConcurrency", "an integer from 1 to 4")).min(1, reviewConcurrencyRule).max(4, reviewConcurrencyRule).optional(),
  autoReviewEnabled: z.boolean(alone("autoReviewEnabled", "a boolean")).optional(),
});
// Unknown keys stay, so verificationCommand reaches the handler untouched.
export const boardSettings = z.unknown().superRefine(oneSettingGroup).pipe(boardSettingFields);
/**
 * A board settings request as docs/openapi.json describes it, from the groups `oneSettingGroup` checks: one group per
 * request, with every key the group requires, a lone key required, and at least one key of a group of optional keys.
 * Auto-pickup's toggle goes alone, its limits go without it, or both go together marked `autoPickupToggle: true`.
 */
const settingsRequest = (title: string, keys: readonly string[], required: readonly string[], extra: z.core.$ZodLooseShape = {}) => {
  const fields: Record<string, z.ZodType> = boardSettingFields.shape;
  const shape = Object.fromEntries(keys.map(key => [key, key === "verificationCommand"
    ? z.unknown().optional().meta({ deprecated: true, description: "Ignored; older clients send it with autoReviewEnabled." })
    : required.includes(key) ? (fields[key] as z.ZodOptional).unwrap() : fields[key]]));
  const request = z.strictObject({ ...shape, ...extra }).meta({ title });
  return required.length || Object.keys(extra).length ? request : request.meta({ title, minProperties: 1 });
};
export const boardSettingsRequest = z.union(settingGroups.flatMap(group => {
  if (group.name === "pickup") return [
    settingsRequest("pickup toggle", ["autoPickupEnabled"], ["autoPickupEnabled"]),
    settingsRequest("pickup limits", pickupLimitKeys, []),
    settingsRequest("pickup toggle with limits", ["autoPickupEnabled", ...pickupLimitKeys], ["autoPickupEnabled"], { autoPickupToggle: z.literal(true) }),
  ];
  const named = group.keys.filter(key => key !== "verificationCommand");
  const required: readonly string[] = "required" in group ? group.required : named.length === 1 ? named : [];
  return [settingsRequest(group.name, group.keys, required)];
}));

const viewRule = rule("Send a viewer id, whether it is looking, and the update's revision");
export const chatView = z.object({ viewer: z.string(viewRule).regex(/^[\w-]{1,64}$/, viewRule), looking: z.boolean(viewRule), revision: z.int(viewRule).min(1, viewRule) });
export const chatMessageRule = rule("Write a message of up to 16000 characters");
const discussionRule = rule("Write a message of up to 4000 characters, or attach a file"), attachmentIdsRule = rule("attachmentIds must be an array of attachment IDs");
export const discussionMessage = z.object({
  attachmentIds: z.array(z.string(attachmentIdsRule).regex(/^[\w-]+$/, attachmentIdsRule), attachmentIdsRule).max(50, attachmentIdsRule).default([]),
  message: z.string(discussionRule).max(messageLimit, discussionRule),
}).refine(input => input.message.trim() !== "" || input.attachmentIds.length > 0, discussionRule)
  .meta({ anyOf: [{ properties: { message: nonBlank } }, { required: ["attachmentIds"], properties: { attachmentIds: { minItems: 1 } } }] });
const loopRule = rule("Unknown loop action");
/** What the page of one loop can do to it. The command in TOPIARY_LOOPS_COMMAND checks the schedule and the text. */
export const loopAction = z.discriminatedUnion("action", [
  z.object({ action: z.enum(["pause", "resume", "restart", "run"]) }),
  z.object({ action: z.literal("schedule"), schedule: z.string(rule("schedule must be text of at most 200 characters")).max(200, rule("schedule must be text of at most 200 characters")).describe("A systemd calendar expression, or empty for the loop's original schedule.") }),
  z.object({ action: z.literal("save"), hash: fingerprint("hash must be the hash the instructions had"), text: z.string(rule("Instructions must be text of at most 30,000 characters")).max(30_000, rule("Instructions must be text of at most 30,000 characters")) }),
], loopRule);
export type LoopAction = z.infer<typeof loopAction>;
const commentRule = rule("Invalid review comment");
/** The lifecycle checks a draft's path length and line; the document carries both. */
export const reviewComment = z.object({
  fingerprint: fingerprint("Invalid review comment"),
  path: z.string(commentRule).meta({ maxLength: 1000, description: `The file's path in the diff, or empty for a comment on the whole card. ${utf16Limit(1000)}` }),
  line: z.int(commentRule).describe("The line's position in the file's diff, from 1. Ignored for a comment on the whole card."),
  body: z.string(commentRule).max(messageLimit, commentRule).refine(value => value.trim() !== "", commentRule).meta({ ...nonBlank, description: utf16Limit(messageLimit) }),
}).meta({ anyOf: [{ properties: { path: { const: "" } } }, { properties: { line: { minimum: 1 } } }] });
const prRule = rule("Pull request title (up to 250 characters) and body (up to 20,000) are required");
/** A pull request's title and body, checked on GitHub boards only; a local board's Approve ignores them. */
export const pullRequestDraft = z.object({ title: z.string(prRule).max(250, prRule).refine(value => value.trim() !== "", prRule).meta(nonBlank), body: z.string(prRule).max(20_000, prRule) });
const closeRule = rule("note must be text of at most 500 characters");
export const closeReview = z.object({ reason: z.enum(closeReasons, rule(`reason must be one of ${closeReasons.join(", ")}`)).nullish(), note: z.string(closeRule).max(500, closeRule).nullish(), ...expected }, rule("Expected a JSON object"))
  .refine(input => !(input.note?.trim() && input.reason == null), rule("A note needs a reason; use reason other for free text"))
  .meta({ anyOf: [{ properties: { note: { anyOf: [{ type: "null" }, { type: "string", pattern: "^\\s*$" }] } } }, { required: ["reason"], properties: { reason: { type: "string" } } }] });
const humanCheckRule = rule("Send runId, revision, index and ticked");
/** A tick or untick on the agent review's checklist of checks only a person can do; `revision` is the list the person saw. */
export const humanCheck = z.object({
  runId: z.string(humanCheckRule).regex(/^[\w-]+$/, humanCheckRule),
  revision: z.int(humanCheckRule),
  // Board checks it (`checkIndex`), and that the review has that many checks.
  index: z.number(humanCheckRule).meta({ type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER, description: "The check's position in the review's list, from 0." }),
  ticked: z.boolean(humanCheckRule),
});

type ApproveChecks = { review(value: unknown): { fingerprint: string }; pullRequest(value: unknown): { title: string; body: string } };
/**
 * What an Approve asks for, read as its handler reads it after the card lookup. `agentApproved: true` approves what
 * the agent reviewer saw, whatever else is sent. Otherwise it needs the reviewed diff's fingerprint, and on a GitHub
 * board the pull request's title and body when either is sent; a local board ignores them.
 */
export function approveRequest(integration: "local" | "github-pr", input: { agentApproved?: unknown; title?: unknown; body?: unknown }, check: ApproveChecks):
  { agentApproved: true } | { fingerprint: string; draft?: { title: string; body: string } } {
  if (input.agentApproved === true) return { agentApproved: true };
  const { fingerprint } = check.review(input);
  if (integration !== "github-pr" || (input.title === undefined && input.body === undefined)) return { fingerprint };
  return { fingerprint, draft: check.pullRequest({ title: input.title, body: input.body }) };
}

// Query parameters. Handlers read these with the functions below; server/contract.ts documents each one, and
// tests/openapi.test.ts checks that the two agree on examples.
// The document's patterns for the decimals Number() reads below: surrounding whitespace, a sign, leading zeros and a
// fraction of zeros. Each quantifier meets only characters the next one cannot take, so a long refused value fails fast.
const decimal = (digits: string) => `\\+?${digits}(?:\\.0*)?`;
/** `?days=` of GET /api/stats: whole days from 1 to 3650, or all. */
export const statsDays = `^(?:all|\\s*${decimal("0*(?:[1-9]\\d{0,2}|[12]\\d{3}|3[0-5]\\d{2}|36[0-4]\\d|3650)")}\\s*)$`;
/**
 * `?after=` of GET /api/logs: empty, any spelling of zero (-0 and .0 included), or a whole number of up to 308
 * digits, which a finite Number always holds.
 */
export const logsAfterPattern = `^\\s*(?:(?:${decimal("(?:0+(?:[1-9]\\d{0,307})?|[1-9]\\d{0,307})")}|[+-]?\\.0+|-0+(?:\\.0*)?)\\s*)?$`;
/** What the document's patterns leave out of Number(), which the server uses to read both. */
export const numberRule = "The server reads it with JavaScript's Number(), so it also takes exponent (3e1), hexadecimal (0x1e), binary and octal forms of the same whole numbers, and a decimal Number() rounds to one, such as 30.0000000000000001.";
/** The stats range: null for all time, 30 days when absent. Any spelling Number() reads as a whole number in range is accepted. */
export function statsRange(value: string | null): number | null {
  const range = value ?? "30", days = range === "all" ? null : Number(range);
  if (days !== null && (!Number.isInteger(days) || days < 1 || days > 3650)) throw new Error("days must be a whole number from 1 to 3650, or all");
  return days;
}
/** `?after=` of GET /api/logs: the last sequence number the caller has, 0 when absent. */
export function logsAfter(value: string | null): number {
  const after = Number(value ?? 0);
  if (!Number.isInteger(after) || after < 0) throw new Error("after must be a whole number");
  return after;
}
/** `?name=` of a raw upload: the file's name, not blank and at most 255 UTF-16 code units. */
export function uploadName(value: string | null): string {
  const name = value ?? "";
  if (!name.trim() || name.length > 255) throw new Error("Name the file with ?name= (up to 255 characters)");
  return name;
}
/** A raw upload's media type: its Content-Type without parameters, lower-cased, or application/octet-stream when there is none. */
export const mediaType = /^[\w.+-]+\/[\w.+-]+$/;
export function uploadType(header: string | undefined): string {
  const type = (header ?? "").split(";")[0].trim().toLowerCase() || "application/octet-stream";
  if (!mediaType.test(type)) throw new Error("Content-Type must be a media type such as image/png");
  return type;
}
/** `?path=` of GET /api/path-suggestions: at most 1024 UTF-16 code units. */
export const maxSuggestedPath = 1024;
export function suggestedPath(value: string | null): string {
  const input = value ?? "";
  if (input.length > maxSuggestedPath) throw new Error("Path is too long");
  return input;
}
