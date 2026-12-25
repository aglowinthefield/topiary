import { constants } from "node:fs";
import { open, realpath, type FileHandle } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve, sep } from "node:path";
import { parentPort, workerData } from "node:worker_threads";
import type { NurseryTrail } from "../shared/api.js";
import { StoryBuilder, type StoryReading } from "./run-story.ts";
import { addSecret, redactSessionText } from "./secrets.ts";

export type Session = { id: string; sessionFile: string | null; sessionId: string; startedAt: string; finishedAt: string | null };
export type Reading = { calls: NurseryTrail; partial: boolean };
// These are literal fragments in error output, not inferred causes. Do not surface arbitrary tool output.
const fragments = ["No such file or directory", "ENOENT", "command not found", "timed out", "Permission denied", "syntax error", "error TS"];
const missing = { calls: null, partial: false };

// Only the first command line or a path. Never send prompts, thoughts, replies, file contents or tool output.
function preview(tool: string, args: Record<string, unknown> | undefined) {
  const value = tool === "bash" ? args?.command : args?.path;
  if (typeof value !== "string") return "";
  const safe = redactSessionText(value, "[command hidden]").trim();
  const line = safe.slice(0, 200).split(/\r?\n/, 1)[0];
  return line + (line.length < safe.length ? "…" : "");
}

// Discard overlong records as we go. A growing session cannot extend this snapshot or its last line.
async function* sessionLines(handle: FileHandle, size: number) {
  const line = Buffer.allocUnsafe(2 * 1024 * 1024);
  let length = 0;
  for await (const chunk of handle.createReadStream({ autoClose: false, end: size - 1 })) {
    let start = 0;
    while (start < chunk.length) {
      const newline = chunk.indexOf(10, start);
      const end = newline < 0 ? chunk.length : newline;
      if (length + end - start <= line.length) chunk.copy(line, length, start, end);
      length += end - start;
      if (newline >= 0) {
        yield length <= line.length ? line.toString("utf8", 0, length) : "";
        length = 0;
      }
      start = end + 1;
    }
  }
  if (length) yield length <= line.length ? line.toString("utf8", 0, length) : "";
}

/** Pi can continue a session across several attempts. Attribute a call by the timestamp of its assistant entry,
 * not the message timestamp (generation start) or the file's mtime. Limit even a single oversized JSONL record. */
export async function readSession(run: Session, root = join(homedir(), ".pi", "agent", "sessions"), story?: StoryBuilder): Promise<Reading> {
  const file = run.sessionFile;
  if (!run.sessionId || !run.startedAt || !file || !file.endsWith(".jsonl") || !resolve(file).startsWith(root + sep)) return missing;
  // SQLite records interrupted runs as UTC without a zone.
  const stamp = (value: string) => Date.parse(value.includes("T") ? value : `${value.replace(" ", "T")}Z`);
  const start = stamp(run.startedAt), end = run.finishedAt === null ? Infinity : stamp(run.finishedAt);
  if (!(start <= end)) return missing;
  try {
    // The sessions folder may itself be reached through a link, but nothing in it may lead out.
    if (!(await realpath(file)).startsWith(await realpath(root) + sep)) return missing;
    const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || !stat.size || stat.size > 64 * 1024 * 1024) return missing;
      const calls: NonNullable<NurseryTrail> = [];
      const pending = new Map<string, number>();
      let header = false, partial = false;
      for await (const line of sessionLines(handle, stat.size)) {
        let entry;
        try { entry = JSON.parse(line); }
        catch { if (!header) return missing; partial = true; continue; }
        if (!header) {
          if (entry?.type !== "session" || entry.id !== run.sessionId) return missing;
          if (story && typeof entry.cwd === "string") story.root = redactSessionText(entry.cwd).slice(0, 1024);
          header = true;
          continue;
        }
        if (typeof entry?.timestamp !== "string") continue;
        const at = Date.parse(entry.timestamp), message = entry.message;
        if (!(at >= start && at <= end)) continue;
        const timestamp = new Date(at).toISOString();
        if (story) {
          if (story.steps.length === 1024) return {calls, partial: true};
          story.entry(entry, timestamp);
        }
        if (entry.type !== "message") continue;
        if (message?.role === "toolResult") {
          const index = pending.get(message.toolCallId);
          if (index === undefined) continue;
          pending.delete(message.toolCallId);
          story?.result(index, message, timestamp);
          const call = calls[index];
          if (Number.isFinite(message.durationMs) && message.durationMs >= 0) call.durationMs = message.durationMs;
          if (typeof message.isError === "boolean") call.result = message.isError ? "error" : "ok";
          if (message.isError === true && Array.isArray(message.content)) {
            for (const part of message.content) {
              if (typeof part?.text !== "string") continue;
              for (const phrase of fragments) if (part.text.includes(phrase) && !call.mentions.includes(phrase)) call.mentions.push(phrase);
            }
          }
        } else if (message?.role === "assistant" && Array.isArray(message.content)) {
          for (const part of message.content) {
            if (part?.type !== "toolCall" || typeof part.name !== "string") continue;
            if (calls.length === 512) return { calls, partial: true };
            const call = { at, tool: redactSessionText(part.name).slice(0, 48), preview: preview(part.name, part.arguments), durationMs: null, mentions: [], result: "unknown" as const };
            story?.call(part, timestamp);
            if (typeof part.id === "string" && part.id.length <= 512) pending.set(part.id, calls.length);
            calls.push(call);
          }
        }
      }
      return header ? { calls, partial } : missing;
    } finally { await handle.close(); }
  } catch { return missing; }
}

export async function readStory(run: Session, root?: string, step?: number) {
  const story = new StoryBuilder(step);
  const {calls, partial} = await readSession(run, root, story);
  const recorded = calls !== null;
  const summary: StoryReading = {recorded, partial, files: recorded ? story.files : [], steps: recorded ? story.steps : []};
  return {summary, detail: recorded ? story.detail : undefined};
}

// Node's native TypeScript stripping runs this file without loading the application or its database.
if (parentPort && workerData?.nursery) {
  const { sessions, secrets }: { sessions: Session[]; secrets: string[] } = workerData;
  secrets.forEach(addSecret);
  if (workerData.story) {
    const {summary, detail} = await readStory(sessions[0], undefined, workerData.step);
    parentPort.postMessage(workerData.step === undefined ? {summary} : {detail});
  } else {
    for (const session of sessions) parentPort.postMessage({ id: session.id, reading: await readSession(session) });
  }
}
