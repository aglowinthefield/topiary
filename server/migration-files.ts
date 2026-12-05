import { readdirSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { Migration } from "./migrate.js";

/**
 * Every file in server/migrations, by file name, each loaded on demand. The npm package's bundle has no migrations
 * directory to read, so scripts/package.mjs swaps this module for one that imports the same files statically.
 */
const dir = join(import.meta.dirname, "migrations");
export const migrationFiles: Record<string, () => Promise<{ default: Migration["up"] }>> = Object.fromEntries(
  readdirSync(dir).map(file => [file, () => import(pathToFileURL(join(dir, file)).href)]));
