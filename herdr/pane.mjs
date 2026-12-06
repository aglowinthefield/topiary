#!/usr/bin/env node
// The topiary plugin's pane: topiary running --watch, which q or Ctrl-C closes. When it cannot start (not on PATH,
// TOPIARY_URL wrong) the pane stays open on the error until Enter, since Herdr closes a pane whose command exits.
// It goes through the shell because on Windows `topiary` is npm's topiary.cmd shim, which only a shell can start.
import { spawnSync } from "node:child_process";
import { createInterface } from "node:readline";

const { status } = spawnSync("topiary running --watch", { stdio: "inherit", shell: true });
if (status === 0) process.exit(0);
// The shell's "command not found": 127 from sh, 9009 from cmd.exe.
if (status === 127 || status === 9009) console.log("topiary is not on PATH. Run npm link in your Topiary checkout, then toggle this pane again.");
console.log("Press Enter to close.");
const input = createInterface({ input: process.stdin });
await new Promise(resolve => { input.once("line", resolve); input.once("close", resolve); });
process.exit(1);
