import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve, sep } from "node:path";
import { parentPort, workerData } from "node:worker_threads";
import type { NurseryTrail } from "../shared/api.js";
import { addSecret, redact } from "./secrets.ts";

export type Session = { id: string; sessionFile: string | null; sessionId: string; startedAt: string; finishedAt: string };
export type Reading = { calls: NurseryTrail; partial: boolean };
// These are literal fragments in error output, not inferred causes. Do not surface arbitrary tool output.
const fragments = ["No such file or directory", "ENOENT", "command not found", "timed out", "Permission denied", "syntax error", "error TS"];
const missing = { calls: null, partial: false };

// Only the first command line or a path. Never send prompts, thoughts, replies, file contents or tool output.
function preview(tool: string, args: Record<string, unknown> | undefined) {
  const value = tool === "bash" ? args?.command : args?.path;
  if (typeof value !== "string") return "";
  const safe = redact(value).trim();
  const line = safe.slice(0, 200).split(/\r?\n/, 1)[0];
  // The server cannot know credentials pasted into a command independently of its own environment.
  if (tool === "bash" && /(?:password|token|secret|api[-_]?key|authorization|bearer)\s*[:=\s]|:\/\/[^\s/]+:[^\s/]+@/i.test(line)) return "[command hidden]";
  return line + (line.length < safe.length ? "…" : "");
}

/** Pi can continue a session across several attempts. Attribute a call by the timestamp of its assistant entry,
 * not the message timestamp (generation start) or the file's mtime. Limit even a single oversized JSONL record. */
export async function readSession(run: Session, root = join(homedir(), ".pi", "agent", "sessions")): Promise<Reading> {
  const file = run.sessionFile;
  if (!file || !file.endsWith(".jsonl") || !resolve(file).startsWith(root + sep)) return missing;
  const start = Date.parse(run.startedAt), end = Date.parse(run.finishedAt);
  if (!(start <= end)) return missing;
  try {
    if (await realpath(file) !== resolve(file)) return missing;
    const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size > 64 * 1024 * 1024) return missing;
      const calls: NonNullable<NurseryTrail> = [];
      const pending = new Map<string, typeof calls[number]>();
      let header = false, partial = false;
      for await (const line of handle.readLines({ end: Math.max(0, stat.size - 1) })) {
        let entry;
        try { entry = JSON.parse(line); }
        catch { if (!header) return missing; partial = true; continue; }
        if (!header) {
          if (entry?.type !== "session" || entry.id !== run.sessionId) return missing;
          header = true;
          continue;
        }
        if (entry?.type !== "message") continue;
        const at = Date.parse(entry.timestamp), message = entry.message;
        if (!(at >= start && at <= end)) continue;
        if (message?.role === "toolResult") {
          const call = pending.get(message.toolCallId);
          if (!call) continue;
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
            const call = { at, tool: redact(part.name).slice(0, 48), preview: preview(part.name, part.arguments), durationMs: null, mentions: [], result: "unknown" as const };
            calls.push(call);
            if (typeof part.id === "string") pending.set(part.id, call);
          }
        }
      }
      return header ? { calls, partial } : missing;
    } finally { await handle.close(); }
  } catch { return missing; }
}

// Node's native TypeScript stripping runs this file without loading the application or its database.
if (parentPort && workerData?.nursery) {
  const { sessions, secrets }: { sessions: Session[]; secrets: string[] } = workerData;
  secrets.forEach(addSecret);
  for (const session of sessions) parentPort.postMessage({ id: session.id, reading: await readSession(session) });
}
