import { createWriteStream, existsSync, mkdirSync, readdirSync, renameSync, rmSync } from "node:fs";
import { basename, join } from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { IncomingMessage } from "node:http";
import type { Attachment } from "./board.js";

/** The most one file may hold. Large on purpose: screenshots, logs and recordings are the use. */
/** The largest raw upload, in bytes: 1 GiB. */
export const MAX_ATTACHMENT_BYTES = 1024 ** 3;

/** A file name safe to use on disk and in a prompt: no directories, no control characters, never empty or hidden. */
export function safeFileName(name: string): string {
  const clean = basename(name.replace(/\\/g, "/")).replace(/[\u0000-\u001f\u007f<>:"|?*]/g, "_").trim().replace(/^\.+/, "_").slice(0, 150);
  return clean || "file";
}

/**
 * Where an attachment's bytes live: `<data dir>/attachments/<card id>/<attachment id>/<name>`. The name keeps its extension for the agent.
 * Deleting the attachment removes them, and so does purging an archived card's attachments. Cards are never deleted, and archiving a card or removing its board can be undone, so both keep the files.
 */
export const attachmentPath = (dataDir: string, item: Pick<Attachment, "cardId" | "id" | "name">) =>
  join(dataDir, "attachments", item.cardId, item.id, safeFileName(item.name));

/**
 * Streams a request body to the attachment's path without holding it in memory, and returns the byte count.
 * A body over `limit` or a dropped connection removes the partial file and rejects.
 */
export async function storeUpload(req: IncomingMessage, target: string, limit = MAX_ATTACHMENT_BYTES): Promise<number> {
  mkdirSync(join(target, ".."), { recursive: true, mode: 0o700 });
  const partial = `${target}.part`;
  let size = 0;
  const counter = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      size += chunk.length;
      done(size > limit ? new Error(`File is larger than the ${Math.round(limit / 1024 ** 2)} MB limit`) : null, chunk);
    },
  });
  try {
    await pipeline(req, counter, createWriteStream(partial, { mode: 0o600 }));
    if (req.aborted || !req.complete) throw new Error("Upload was interrupted");
    renameSync(partial, target);
  } catch (error) {
    rmSync(partial, { force: true });
    throw error;
  }
  return size;
}

export function removeAttachmentFiles(dataDir: string, item: Pick<Attachment, "cardId" | "id">) {
  rmSync(join(dataDir, "attachments", item.cardId, item.id), { recursive: true, force: true });
}

/** Removes everything stored for a card: `<data dir>/attachments/<card id>/`. Cannot be undone. */
export function removeCardAttachmentFiles(dataDir: string, cardId: string) {
  rmSync(join(dataDir, "attachments", cardId), { recursive: true, force: true });
}

/**
 * Removes attachment folders no row points to: an upload cut off by a crash (only a `.part` file), or one stored just
 * before its row failed to insert. Run it at startup, before any upload can be in flight. Returns how many it removed.
 *
 * Only deleting one attachment or purging an archived card's attachments removes files on purpose. Removing a board and
 * archiving a card can both be undone, so their files stay, and cards are never deleted. If hard deletion of cards or boards is ever added, it must remove
 * `<data dir>/attachments/<card>` along with the rows.
 */
export function sweepOrphanAttachments(dataDir: string, known: Pick<Attachment, "cardId" | "id">[]): number {
  const root = join(dataDir, "attachments");
  if (!existsSync(root)) return 0;
  const keep = new Set(known.map(item => `${item.cardId}/${item.id}`));
  let removed = 0;
  for (const card of readdirSync(root, { withFileTypes: true }).filter(entry => entry.isDirectory())) {
    const cardDir = join(root, card.name);
    for (const item of readdirSync(cardDir, { withFileTypes: true }).filter(entry => entry.isDirectory())) {
      if (keep.has(`${card.name}/${item.name}`)) continue;
      rmSync(join(cardDir, item.name), { recursive: true, force: true });
      removed++;
    }
    if (!readdirSync(cardDir).length) rmSync(cardDir, { recursive: true, force: true });
  }
  return removed;
}

/** The prompt lines that tell an agent where a card's files are. Empty when there are none. */
export function attachmentsPrompt(dataDir: string, items: Attachment[]): string {
  if (!items.length) return "";
  const lines = items.map(item => `- ${attachmentPath(dataDir, item)} (${item.name}, ${item.type}, ${item.size} bytes)`);
  return `The operator attached these files to the card. Read them from these paths when they matter to the task:\n${lines.join("\n")}`;
}

/**
 * One shell word for `path`. Windows shells (cmd, PowerShell) take double quotes, and a path cannot contain one there;
 * POSIX shells take single quotes, with any single quote inside closed, escaped and reopened.
 */
export function quoteArg(path: string, platform: string = process.platform): string {
  return platform === "win32" ? `"${path}"` : `'${path.replaceAll("'", `'\\''`)}'`;
}

/**
 * Tells a work agent how to keep evidence. A /tmp path in a report is gone after cleanup and unreadable from the board,
 * so screenshots and other generated files go through `topiary attach`, which saves them as this card's attachments
 * and prints markdown for the report. The server address reaches the CLI through the agent's environment. Empty when
 * the CLI or the card's board is unknown. On a pull request board (`prMode`), the agent may also publish before/after
 * images where the repository's own instructions allow it, since the attachments never reach GitHub.
 */
export function evidencePrompt(attach: { cli: string } | undefined, boardId: string | undefined, cardId: string, prMode: boolean, platform: string = process.platform): string {
  if (!attach || !boardId) return "";
  const publish = prMode ? ", with one exception, which also overrides any ban above on committing, pushing or posting externally: when this repository's own agent instructions, as they stand on its main branch, allow publishing pull request screenshots without asking and give a command or place for it, publish this card's before/after images that way, and only there, including any commit and push that command makes in the evidence repository or branch it names. Look at every image first and leave out anything private or any customer data. Publish nothing but those images, and never put them on the card branch. Put the links it prints under a `## Screenshots` heading near the end of your report, just before any known gaps, so they reach the pull request: one https link per image, even when its attachment line is in the report too, since a link to the evidence branch or folder shows no image there. If publishing fails, give the error under known gaps" : "";
  return `Screenshots, recordings, logs and any other file you generate as evidence must be saved as attachments of this card before you finish, because files under /tmp or elsewhere on disk are not durable and the reviewer cannot open them. Save them with \`node ${quoteArg(attach.cli, platform)} attach ${cardId} --board ${boardId} FILE...\`; it prints one markdown line per file. Paste those lines into your final report (images appear inline in Topiary; in a GitHub pull request they become text, since Topiary never publishes attachments there) instead of reporting local paths. Do not upload files anywhere else${publish}. Check that a screenshot shows what you claim before attaching or publishing it, and say plainly when a capture could not be verified.`;
}
