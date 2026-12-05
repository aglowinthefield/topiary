import { homedir } from "node:os";
import { join, resolve } from "node:path";

/**
 * Where the board's data lives: `TOPIARY_DATA_DIR`, else `~/.local/share/topiary`. The server and `topiary doctor` share
 * it. Always absolute: a relative setting is taken from the working directory, since Git and the run shims use the
 * path from other directories.
 */
export function dataDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.TOPIARY_DATA_DIR ? resolve(env.TOPIARY_DATA_DIR) : join(homedir(), ".local", "share", "topiary");
}
