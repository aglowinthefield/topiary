import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const toggleScript = fileURLToPath(new URL("../herdr/toggle.mjs", import.meta.url));
const paneScript = fileURLToPath(new URL("../herdr/pane.mjs", import.meta.url));

// A stand-in for the herdr CLI: each session (socket) numbers its panes from w1:p2, as real sessions do, and closes
// only its own plugin panes. With FAKE_HERDR_HOLD set, \`plugin pane open\` reports itself in that directory and waits
// for a \`release\` file there before it answers, so a test can hold one toggle mid-open.
const fakeHerdr = `#!/usr/bin/env node
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const file = join(process.env.FAKE_HERDR_DIR, encodeURIComponent(process.env.HERDR_SOCKET_PATH) + ".json");
const load = () => existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : { next: 2, panes: [] };
let state = load();
const args = process.argv.slice(2).join(" ");
const save = () => writeFileSync(file, JSON.stringify(state));
const hold = process.env.FAKE_HERDR_HOLD;
if (hold && args.startsWith("plugin pane open")) {
  writeFileSync(join(hold, "opening-" + process.pid), "");
  const pause = new Int32Array(new SharedArrayBuffer(4));
  for (const end = Date.now() + 10000; !existsSync(join(hold, "release")) && Date.now() < end;) Atomics.wait(pause, 0, 0, 20);
  state = load();
}
if (args.startsWith("plugin pane open")) {
  const id = "w1:p" + state.next++;
  state.panes.push(id); save();
  console.log(JSON.stringify({ result: { plugin_pane: { pane: { pane_id: id } } } }));
} else if (args.startsWith("plugin pane close")) {
  const id = process.argv.at(-1);
  if (!state.panes.includes(id)) { console.error("plugin pane not found"); process.exit(1); }
  state.panes = state.panes.filter(pane => pane !== id); save();
} else if (args.startsWith("pane layout")) {
  console.log(JSON.stringify({ result: { layout: { panes: [{ pane_id: process.argv.at(-1), rect: { width: 60 } }] } } }));
} else if (args.startsWith("pane resize")) {
  state.resized = process.argv.slice(2); save();
} else process.exit(2);
`;

test("the Herdr toggle closes only the view its own session opened, though sessions share a state directory", { skip: process.platform === "win32" && "the fake herdr is a script, which Windows cannot run as HERDR_BIN_PATH" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "topiary-herdr-")), fake = join(dir, "herdr"), states = join(dir, "state");
  writeFileSync(fake, fakeHerdr);
  chmodSync(fake, 0o755);
  try {
    const run = (socket: string) => execFileSync(process.execPath, [toggleScript], {
      env: { ...process.env, HERDR_BIN_PATH: fake, HERDR_PLUGIN_STATE_DIR: states, HERDR_SOCKET_PATH: socket, FAKE_HERDR_DIR: dir },
    });
    const session = (socket: string) => {
      const file = join(dir, `${encodeURIComponent(socket)}.json`);
      return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : { panes: [] };
    };
    const alpha = "/run/herdr/sessions/alpha/herdr.sock", beta = "/run/herdr/sessions/beta/herdr.sock";
    run(alpha);
    run(beta);
    assert.deepEqual([session(alpha).panes, session(beta).panes], [["w1:p2"], ["w1:p2"]], "both sessions open a view, with the same pane ID");
    assert.deepEqual(session(alpha).resized, ["pane", "resize", "--pane", "w1:p2", "--direction", "right", "--amount", String(20 / 120)], "narrowed to 40 columns");
    run(alpha);
    assert.deepEqual([session(alpha).panes, session(beta).panes], [[], ["w1:p2"]], "alpha's toggle closes alpha's view only");
    run(beta);
    assert.deepEqual(session(beta).panes, [], "beta still knows its own view");
    assert.deepEqual(readdirSync(states), [], "a closed view leaves no saved ID");

    // Quit with Ctrl-C: the saved ID is stale, Herdr refuses to close it, and the toggle opens a new view.
    run(alpha);
    writeFileSync(join(dir, `${encodeURIComponent(alpha)}.json`), JSON.stringify({ ...session(alpha), panes: [] }));
    run(alpha);
    assert.deepEqual(session(alpha).panes, ["w1:p4"]);
    assert.equal(readdirSync(states).length, 1, "one saved ID per session");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("two toggles at once take turns: the second closes the view the first opened", { skip: process.platform === "win32" && "the fake herdr is a script, which Windows cannot run as HERDR_BIN_PATH" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "topiary-herdr-")), fake = join(dir, "herdr"), hold = join(dir, "hold");
  writeFileSync(fake, fakeHerdr);
  chmodSync(fake, 0o755);
  mkdirSync(hold);
  const socket = "/run/herdr/sessions/alpha/herdr.sock";
  const env = { ...process.env, HERDR_BIN_PATH: fake, HERDR_PLUGIN_STATE_DIR: join(dir, "state"), HERDR_SOCKET_PATH: socket, FAKE_HERDR_DIR: dir, FAKE_HERDR_HOLD: hold };
  const toggle = () => {
    const child = spawn(process.execPath, [toggleScript], { env });
    let stderr = "";
    child.stderr.on("data", chunk => { stderr += chunk; });
    return { stderr: () => stderr, done: new Promise<number | null>(resolve => child.on("close", resolve)) };
  };
  const openings = () => readdirSync(hold).filter(name => name.startsWith("opening-")).length;
  const until = async (check: () => boolean) => { for (const end = Date.now() + 10_000; !check();) { if (Date.now() > end) throw new Error("timed out"); await new Promise(resolve => setImmediate(resolve)); } };
  try {
    const first = toggle();
    await until(() => openings() === 1);
    // The first toggle is opening its view. The second must wait for it rather than open another; without the lock
    // it would reach Herdr's open too, and the test would see two openings.
    const second = toggle();
    await until(() => second.stderr().includes("Waiting for another toggle") || openings() > 1);
    writeFileSync(join(hold, "release"), "");
    assert.deepEqual(await Promise.all([first.done, second.done]), [0, 0]);
    assert.equal(openings(), 1, "only one view was opened");
    const panes = JSON.parse(readFileSync(join(dir, encodeURIComponent(socket) + ".json"), "utf8")).panes;
    assert.deepEqual(panes, [], "and the second toggle closed it");
    assert.deepEqual(readdirSync(join(dir, "state")), [], "no saved ID or lock is left behind");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("the Herdr pane runs topiary from PATH, the npm shim on Windows too, and stays open on a failure until Enter", () => {
  const dir = mkdtempSync(join(tmpdir(), "topiary-herdr-")), bin = join(dir, "bin"), empty = join(dir, "empty");
  mkdirSync(bin);
  mkdirSync(empty);
  // As npm link installs it: a .cmd shim on Windows, an executable elsewhere.
  if (process.platform === "win32") writeFileSync(join(bin, "topiary.cmd"), "@echo ran %*\r\n@exit /b %FAKE_EXIT%\r\n");
  else {
    writeFileSync(join(bin, "topiary"), "#!/bin/sh\necho \"ran $*\"\nexit $FAKE_EXIT\n");
    chmodSync(join(bin, "topiary"), 0o755);
  }
  // Windows spells it Path, and a second PATH key would leave the child's lookup ambiguous.
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toUpperCase() !== "PATH"));
  const pane = (path: string, exit: number) => {
    const child = spawnSync(process.execPath, [paneScript], { env: { ...env, PATH: path, FAKE_EXIT: String(exit) }, input: "\n", encoding: "utf8" });
    return { status: child.status, stdout: child.stdout.replaceAll("\r\n", "\n") }; // cmd.exe's echo ends lines in CRLF
  };
  try {
    const ran = pane(bin, 0);
    assert.deepEqual([ran.status, ran.stdout.trim()], [0, "ran running --watch"], "a clean exit closes the pane at once");
    const failed = pane(bin, 3);
    assert.deepEqual([failed.status, failed.stdout.trim()], [1, "ran running --watch\nPress Enter to close."]);
    const missing = pane(empty, 0);
    assert.equal(missing.status, 1);
    assert.match(missing.stdout, /topiary is not on PATH\. Run npm link[^\n]*\nPress Enter to close\./);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
