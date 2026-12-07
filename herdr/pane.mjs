#!/usr/bin/env node
// The topiary plugin's pane: topiary running --watch, which q or Ctrl-C closes. When it cannot start (not on PATH,
// TOPIARY_URL wrong) the pane stays open on the error until Enter, since Herdr closes a pane whose command exits.
// It goes through the shell because on Windows `topiary` is npm's topiary.cmd shim, which only a shell can start.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { delimiter, join } from "node:path";
import { createInterface } from "node:readline";

// Looked up here rather than read from the shell's exit code, which cmd.exe does not keep to one value.
const names = process.platform === "win32" ? (process.env.PATHEXT || ".CMD;.EXE").split(";").map(ext => `topiary${ext}`) : ["topiary"];
const onPath = (process.env.PATH ?? "").split(delimiter).some(dir => dir && names.some(name => existsSync(join(dir, name))));
if (!onPath) console.log("topiary is not on PATH. Run npm link in your Topiary checkout, then toggle this pane again.");
else if (spawnSync("topiary running --watch", { stdio: "inherit", shell: true }).status === 0) process.exit(0);
console.log("Press Enter to close.");
const input = createInterface({ input: process.stdin });
await new Promise(resolve => { input.once("line", resolve); input.once("close", resolve); });
process.exit(1);
