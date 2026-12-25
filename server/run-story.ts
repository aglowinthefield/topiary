import { isAbsolute, relative } from "node:path";
import type { RunStory, StoryCall, StoryStep, StoryStepDetail } from "../shared/run-story.js";
import { checkPassed, readCommand, readScript } from "./read-command.ts";
import { redact } from "./secrets.ts";

// The Nursery worker supplies only validated entries from this attempt. No paths named by a tool are opened.
const maxFiles = 400, maxSaid = 700, maxLabel = 220, maxDetail = 60_000;

// Besides server secrets, hide pasted credentials before splitting commands into paths or clipping previews.
export function sessionText(value: string, hidden = "[redacted]") {
  const safe = redact(value);
  return /(?:password|token|secret|api[-_]?key|authorization|bearer)["']?[:=\s]|:\/\/[^\s/:]+:[^\s/]+@/i.test(safe) ? hidden : safe;
}

type Block = { type: string; text?: string; thinking?: string; id?: string; name?: string; arguments?: Record<string, unknown> };
type Usage = { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; cost?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; total?: number } };
type Entry = {
  type: string; timestamp?: string; cwd?: string; summary?: string; tokensBefore?: number; usage?: Usage; kind?: string; note?: string; content?: unknown; display?: boolean;
  message?: { role: string; content: string | Block[]; usage?: Usage; durationMs?: number; stopReason?: string; errorMessage?: string; toolCallId?: string; isError?: boolean; nestedCalls?: { calls?: { name: string; arguments?: Record<string, unknown> }[] } };
};

const flat = (text: string) => text.replace(/\s+/g, " ").trim();
const text = (value: unknown) => typeof value === "string" ? value : "";
const textOf = (content: unknown): string => typeof content === "string" ? content
  : Array.isArray(content) ? content.map((part: Block) => part?.type === "text" ? text(part.text) : part?.type === "image" ? "[image]" : "").filter(Boolean).join("\n") : "";
const number = (n: unknown) => typeof n === "number" && Number.isFinite(n) && n >= 0 ? n : 0;
const earlier = (iso: string, ms: number) => new Date(Date.parse(iso) - ms).toISOString();

function fileAt(telling: StoryBuilder, path: string): number[] {
  const root = telling.root;
  let full = sessionText(path).slice(0, 1024).replace(/^\.\//, "");
  if (isAbsolute(full) && root) { const inside = relative(root, full); if (!inside.startsWith("..")) full = inside; }
  const known = telling.fileIndex.get(full);
  if (known !== undefined) return [known];
  if (!full || telling.files.length >= maxFiles) return [];
  telling.files.push({ path: redact(full), outside: isAbsolute(full) || full.startsWith("~") || full.startsWith("..") });
  telling.fileIndex.set(full, telling.files.length - 1);
  return [telling.files.length - 1];
}
const filesAt = (telling: StoryBuilder, paths: string[]) => [...new Set(paths.flatMap(path => fileAt(telling, path)))];

const lines = (value: string) => value ? value.split("\n").length : 0;
/** An edit's changed lines: those the old and new text don't share at either end. */
function changedLines(before: string, after: string): [added: number, removed: number] {
  const a = before.split("\n"), b = after.split("\n");
  let start = 0, end = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  while (end < a.length - start && end < b.length - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end++;
  return [b.length - start - end, a.length - start - end];
}

function applyEdits(telling: StoryBuilder, call: StoryCall, name: string, args: Record<string, unknown>) {
  const [file] = fileAt(telling, text(args.path) || text(args.file_path));
  if (file === undefined) return;
  if (!call.changes.includes(file)) call.changes.push(file);
  if (name === "write") { call.added += lines(text(args.content)); return; }
  const edits = Array.isArray(args.edits) ? args.edits as { oldText?: unknown; newText?: unknown }[] : [args];
  for (const edit of edits) {
    const before = text(edit?.oldText), after = text(edit?.newText), [added, removed] = changedLines(before, after);
    call.added += added; call.removed += removed;
    const taken = telling.removed.get(file) ?? new Set();
    if (after.trim().length > 12 && taken.has(after)) call.undoes = true;
    if (before.length < 20_000 && taken.size < 200) taken.add(before);
    telling.removed.set(file, taken);
  }
}

function readCall(telling: StoryBuilder, block: Block, startedAt: string): { call: StoryCall; command: string } {
  const name = sessionText(text(block.name)).slice(0, 48), args = block.arguments ?? {}, command = sessionText(text(args.command), "[command hidden]");
  const call: StoryCall = { tool: name, kind: "run", label: "", check: "", startedAt, ms: 0, failed: false, passed: null, open: true, looks: [], changes: [], added: 0, removed: 0, undoes: false };
  if (name === "bash") {
    const reading = readCommand(command);
    Object.assign(call, { kind: reading.kind, check: sessionText(reading.check).slice(0, 80), undoes: reading.undoes, looks: filesAt(telling, reading.looks), changes: filesAt(telling, reading.changes) });
    call.label = command.replace(/^\s*cd\s+\S+\s*(&&|;|\n)\s*/, "");
  } else if (name === "edit" || name === "write") {
    call.kind = "change"; applyEdits(telling, call, name, args); call.label = text(args.path) || text(args.file_path);
  } else if (/^(read|grep|find|ls|glob)$/.test(name)) {
    call.kind = "look"; call.label = [text(args.pattern), text(args.path) || text(args.file_path)].filter(Boolean).join(" in ");
    if (name === "read") call.looks = filesAt(telling, [call.label]);
  } else if (/subagent|supervisor|intercom|^task$/i.test(name)) {
    call.kind = "help"; call.label = [text(args.agent), text(args.task) || text(args.message) || text(args.action)].filter(Boolean).join(": ") || name;
  } else {
    const code = sessionText(text(args.code) || JSON.stringify(args)), script = readScript(code);
    call.kind = script.changes.length ? "change" : script.looks.length ? "look" : "run";
    call.looks = filesAt(telling, script.looks); call.changes = filesAt(telling, script.changes);
    call.label = code;
  }
  call.label = sessionText(call.label);
  if (telling.root) call.label = call.label.replaceAll(`${telling.root}/`, "");
  call.label = redact(flat(call.label.slice(0, maxLabel * 4))).slice(0, maxLabel);
  return { call, command: command.slice(0, 16_384) };
}

function spend(usage: Usage | undefined) {
  const cost = usage?.cost, fresh = number(usage?.input) + number(usage?.cacheWrite);
  return {
    cost: number(cost?.total), spent: { remembered: number(cost?.cacheRead), taken: number(cost?.input) + number(cost?.cacheWrite), written: number(cost?.output) },
    context: fresh + number(usage?.cacheRead), fresh,
  };
}

export type StoryReading = Pick<RunStory, "recorded" | "partial" | "files" | "steps">;

/** Build summaries or one expanded step during the same bounded scan, without caching raw session text. */
export class StoryBuilder {
  root = "";
  steps: StoryStep[] = [];
  files: RunStory["files"] = [];
  fileIndex = new Map<string, number>();
  removed = new Map<number, Set<string>>();
  private calls: { call: StoryCall; command: string; detail?: StoryStepDetail["calls"][number] }[] = [];
  private remaining = maxDetail;
  detail?: StoryStepDetail;
  private readonly requested?: number;

  constructor(step?: number) { this.requested = step; }

  private keep(safe: string) {
    if (safe.length > this.remaining) this.detail!.cut = true;
    const kept = safe.slice(0, this.remaining);
    this.remaining -= kept.length;
    return kept;
  }

  entry(entry: Entry, at: string) {
    const message = entry.message;
    const step: StoryStep = { id: this.steps.length, type: "note", startedAt: at, ms: 0, said: "", thought: "", ...spend(undefined), calls: [], error: null };
    if (entry.type === "compaction") {
      Object.assign(step, spend(entry.usage), { type: "pack", said: text(entry.summary), context: number(entry.tokensBefore) });
    } else if (entry.type === "usage") {
      Object.assign(step, spend(entry.usage), { type: "extra", context: 0,
        said: entry.kind === "cache_warm" ? "Kept the cache warm" : `${text(entry.kind) || "Other"} ${text(entry.note)}`.trim() });
    } else if (entry.type === "custom_message" && entry.display !== false) step.said = textOf(entry.content);
    else if (entry.type === "message" && message?.role === "user") step.said = textOf(message.content);
    else if (entry.type === "message" && message?.role === "assistant") {
      const blocks = Array.isArray(message.content) ? message.content : [];
      step.type = "turn";
      step.ms = number(message.durationMs);
      step.startedAt = earlier(at, step.ms);
      Object.assign(step, spend(message.usage));
      step.said = textOf(message.content);
      step.thought = blocks.map(block => block?.type === "thinking" ? text(block.thinking) : "").filter(Boolean).join("\n");
      if (message.stopReason === "error" || message.stopReason === "aborted") step.error = sessionText(text(message.errorMessage) || message.stopReason).slice(0, 300);
    } else return;
    step.said = sessionText(step.said).trim();
    step.thought = sessionText(step.thought).trim();
    if (step.id === this.requested) {
      this.detail = { said: "", thought: "", calls: [], cut: false };
      this.detail.said = this.keep(step.said);
      this.detail.thought = this.keep(step.thought);
    }
    step.said = step.said.slice(0, maxSaid);
    step.thought = step.thought.slice(0, maxSaid);
    this.steps.push(step);
  }

  call(block: Block, at: string) {
    const step = this.steps.at(-1)!;
    const { call, command } = readCall(this, block, at);
    step.calls.push(call);
    let detail;
    if (step.id === this.requested) {
      const args = block.arguments ?? {};
      const input = text(args.command) || text(args.code) || Object.entries(args).filter(([, value]) => value !== null)
        .map(([key, value]) => `${key}: ${typeof value === "string" ? value : JSON.stringify(value)}`).join("\n");
      detail = { input: this.keep(sessionText(input)), output: "" };
      this.detail!.calls.push(detail);
    }
    this.calls.push({ call, command, detail });
  }

  result(index: number, message: NonNullable<Entry["message"]>, at: string) {
    const {call, command, detail} = this.calls[index];
    const ms = message.durationMs == null ? Math.max(0, Date.parse(at) - Date.parse(call.startedAt)) : number(message.durationMs);
    Object.assign(call, { open: false, ms, startedAt: earlier(at, ms), failed: !!message.isError });
    if (detail || call.kind === "check") {
      const output = sessionText(textOf(message.content));
      if (detail) detail.output = this.keep(output);
      if (call.kind === "check") call.passed = checkPassed(output.slice(-20_000), call.failed, command);
    }
    // A script tool lists the calls it made, which says more than its text.
    const looks = new Set(call.looks);
    for (const nested of message.nestedCalls?.calls ?? []) {
      if (nested?.name === "edit" || nested?.name === "write") { call.kind = "change"; applyEdits(this, call, nested.name, nested.arguments ?? {}); }
      else if (nested?.name === "read") for (const file of fileAt(this, text(nested.arguments?.path))) looks.add(file);
    }
    call.looks = [...looks];
    if (call.kind === "run" && call.looks.length) call.kind = "look";
  }
}
