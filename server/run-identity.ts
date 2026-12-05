import { createHash, sign, verify } from "node:crypto";
import { lstatSync, mkdirSync } from "node:fs";
import { join } from "node:path";

/** The launcher's public key pins the shim across a restart. Only the shim gets the signing key, on stdin. */
export function proof(key: string, purpose: string, value: string): string {
  return sign(null, Buffer.from(JSON.stringify([purpose, value])), key).toString("base64");
}
export function verified(key: string, purpose: string, value: string, signature: unknown): boolean {
  try { return typeof signature === "string" && verify(null, Buffer.from(JSON.stringify([purpose, value])), key, Buffer.from(signature, "base64")); }
  catch { return false; }
}

/** Never take an IPC address from a run file. Even long data paths fit in a Unix socket address. */
export function credentialSocket(dir: string): string {
  if (!process.getuid) throw new Error("Stop active runs before changing webhook credentials on Windows");
  const parent = `/tmp/topiary-ipc-${process.getuid()}`;
  try { mkdirSync(parent, { mode: 0o700 }); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e; }
  const stat = lstatSync(parent);
  if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o077)) throw new Error("Run IPC directory must be owner-only");
  return join(parent, createHash("sha256").update(dir).digest("hex").slice(0, 40) + ".sock");
}
