// The version this copy of Topiary reports: package.json's version plus the short Git hash when it is a checkout.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** A Git checkout of Topiary, as opposed to the npm package, which has no .git and updates through npm. */
export const isCheckout = root => existsSync(join(root, ".git"));

export function readVersion(root = join(dirname(fileURLToPath(import.meta.url)), "..")) {
  let version = "unknown", commit = null;
  try { version = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version ?? version; } catch { /* keep unknown */ }
  // Only a checkout has a commit; in the npm package, git would report whatever repository holds the npm cache.
  if (isCheckout(root)) try { commit = execFileSync("git", ["-C", root, "rev-parse", "--short", "HEAD"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() || null; } catch { /* not a checkout */ }
  return { version, commit };
}

export const formatVersion = ({ version, commit }) => commit ? `${version} (${commit})` : version;
