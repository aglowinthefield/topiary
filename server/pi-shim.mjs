// Owns one card run's Pi process so the run outlives a Topiary server restart. The server starts it detached (in its
// own session, and under a systemd service in its own scope) with the run's directory as its argument, and sends Pi's
// command and the secrets to hide on stdin, so neither is ever written to disk. The directory holds:
// - run.json (from the server): the run's deadline, wrap-up time and messages, cost limit and kill grace.
// - shim.log (from the server, as this shim's stderr): the shim's own errors, redacted and capped.
// - shim.json: signed record of this shim and Pi (pids, start times, cgroup and this directory).
// On Unix the credential socket lives in an owner-only directory. The shim proves its launch identity before
// receiving newly registered secrets and acknowledges them after adding them to its redactor.
// - events.jsonl: Pi's events, cut to the fields the server's reducer reads (server/pi-spool.ts) and redacted. Text a
//   secret may be starting in is held back until the next text shows whether it is one.
// - stderr.log: the redacted tail of Pi's stderr.
// - stop-reason: why the run is stopping, written by the server or by this shim, first one wins.
// - wrap-up-sent: claimed by whichever of the server and this shim sends the wrap-up message first, holding when it was sent.
// - pi-exit.json: how Pi exited, written the moment it does; from then on the deadline and wrap-up no longer apply.
// - exit.json: how Pi exited, written once nothing of Pi's process group, or of the run's systemd scope, is left.
//
// The shim enforces the run's deadline, wrap-up and cost limit itself, so they hold while no server is running. Pi leads
// its own process group, which the tools it starts join. A stop (stop-reason appears, the run directory is removed, or
// SIGTERM reaches the shim) ends that group: SIGTERM first, then SIGKILL every grace period until it is gone. Whatever
// is left of the group when Pi exits is ended the same way. The event log, stderr and the shim's own errors are capped;
// a run whose log outgrows its cap or can't be written is stopped, and exit.json says why.
import { spawn } from "node:child_process";
import { closeSync, existsSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { createServer } from "node:net";
import { proof, credentialSocket } from "./run-identity.ts";
import { basename, join } from "node:path";
import { addSecret, redact, redactValue, settlePending, splitPending } from "./secrets.ts";
import { messageUsage } from "./agent.ts";
import { spoolEvent } from "./pi-spool.ts";
import { processStartTime } from "./platform.ts";

/** Most the event log may hold. Without tool results and message snapshots a long run writes a few MB. */
const SPOOL_MAX = 256 * 1024 * 1024;
/** Most one raw Pi event may take before its newline; a screenshot read back makes events several MB. */
const LINE_MAX = 500_000_000;
const STDERR_TAIL = 8000;
/** Most of the shim's own diagnostics kept in shim.log. */
const DIAGNOSTICS_MAX = 16_000;

const dir = process.argv[2];
const file = name => join(dir, name);
// The shim's own diagnostics (its stderr is shim.log) are redacted and capped, uncaught errors included.
let diagnostics = 0;
const writeDiagnostics = process.stderr.write.bind(process.stderr);
process.stderr.write = chunk => {
  const text = redact(String(chunk)).slice(0, Math.max(0, DIAGNOSTICS_MAX - diagnostics));
  diagnostics += text.length;
  return text ? writeDiagnostics(text) : true;
};
for (const event of ["uncaughtException", "unhandledRejection"]) process.on(event, error => { process.stderr.write(`${error?.stack ?? error}\n`); process.exit(1); });
const writeAtomic = (name, text) => { writeFileSync(file(`${name}.tmp`), text); renameSync(file(`${name}.tmp`), file(name)); };
const noteStop = reason => { try { writeFileSync(file("stop-reason"), reason, { flag: "wx" }); } catch { /* Already stopping. */ } };

const input = await new Promise((resolve, reject) => {
  let text = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", chunk => { text += chunk; }).on("end", () => resolve(text)).on("error", reject);
});
const { command, args, secrets, signingKey, spec } = JSON.parse(input);
const { deadline, wrapUpAt, timeoutLabel, wrapUpMessage, mailbox, graceMs, costLimit } = spec;
for (const secret of secrets) addSecret(secret);

const group = process.platform !== "win32";
// Secrets the server learns after launch never pass through a file.
const SECRETS_MAX = 1024 * 1024;
const signed = (purpose, record) => JSON.stringify({ ...record, signature: signingKey && proof(signingKey, purpose, JSON.stringify(record)) });
if (signingKey && process.platform !== "win32") {
  const socket = credentialSocket(dir);
  const server = createServer({ allowHalfOpen: true }, connection => {
    let body = "", challenged = false;
    connection.setEncoding("utf8");
    connection.on("error", () => {});
    connection.setTimeout(5000, () => connection.destroy());
    connection.on("data", chunk => {
      body += chunk;
      if (!challenged && body.includes("\n")) {
        if (!/^[a-f0-9]{64}\n$/.test(body)) return connection.destroy();
        connection.write(proof(signingKey, "credentials", body.trim()) + "\n");
        body = ""; challenged = true;
      }
      if (body.length > SECRETS_MAX) connection.destroy();
    });
    connection.on("end", () => {
      try {
        const values = JSON.parse(body);
        if (!challenged || !Array.isArray(values) || !values.every(value => typeof value === "string")) return connection.destroy();
        for (const value of values) addSecret(value);
        connection.end("ok");
      } catch { connection.destroy(); }
    });
  });
  server.on("error", () => process.stderr.write("Late credential registration unavailable\n"));
  const mask = process.umask(0o077);
  try { server.listen(socket); } finally { process.umask(mask); }
  server.unref();
  server.on("listening", () => process.on("exit", () => { try { unlinkSync(socket); } catch { /* Already gone. */ } }));
}

// Finish IPC setup and open the spool before spawning any process that would need supervision.
const log = openSync(file("events.jsonl"), "a");
const pi = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"], detached: group, windowsHide: true });
let cgroup = null;
try { if (process.platform === "linux") cgroup = /^0::(.*)$/m.exec(readFileSync("/proc/self/cgroup", "utf8"))?.[1] ?? null; } catch { /* No cgroup v2. */ }
// Pi already runs, so a shim.json that can't be written (a full disk, say) is retried while the shim keeps supervising
// Pi: exiting would leave Pi running with nothing to stop it.
const shimInfo = pi.pid ? signed("identity", { shimPid: process.pid, shimStart: processStartTime(process.pid), piPid: pi.pid, piStart: processStartTime(pi.pid), cgroup, dir }) : null;
let infoWritten = !shimInfo, infoError = false;
const writeInfo = () => {
  if (infoWritten) return;
  try { writeAtomic("shim.json", shimInfo); infoWritten = true; }
  catch (error) { if (!infoError) { infoError = true; process.stderr.write(`Could not write shim.json, retrying: ${error.message}\n`); } }
};
writeInfo();

// Under systemd the shim runs in the run's own scope (named for its run directory), which also holds any tool that left
// Pi's group with setsid. Elsewhere such a tool can't be told apart from the user's other processes.
const scopeProcs = cgroup && basename(cgroup) === `topiary-run-${basename(dir)}.scope` ? `/sys/fs/cgroup${cgroup}/cgroup.procs` : null;
const scopeMembers = () => {
  if (!scopeProcs) return [];
  try { return readFileSync(scopeProcs, "utf8").split("\n").map(Number).filter(pid => pid && pid !== process.pid); } catch { return null; }
};
/**
 * Signals Pi's group (Pi alone on Windows, where the launcher's job ends the rest once this shim exits) and every other process in the run's
 * scope. False once nothing is left.
 */
const signal = sig => {
  let left = false;
  try { if (group) process.kill(-pi.pid, sig); else pi.kill(sig); left = true; } catch (e) { if (e.code === "EPERM") left = true; }
  const members = scopeMembers();
  if (!members) return true; // Unreadable is not empty.
  for (const pid of members) try { process.kill(pid, sig); left = true; } catch { /* Exited meanwhile. */ }
  return left;
};
let killer, killAt = 0;
const stop = () => {
  if (killer) return;
  signal("SIGTERM");
  killAt = Date.now() + graceMs;
  killer = setTimeout(() => signal("SIGKILL"), graceMs);
};
process.on("SIGTERM", stop);
const watchdog = setInterval(() => { writeInfo(); if (!existsSync(dir) || existsSync(file("stop-reason"))) { clearInterval(watchdog); stop(); } }, 200);
const at = (time, action) => setTimeout(action, Math.max(0, time - Date.now()));
const wrapUp = at(wrapUpAt, () => {
  try { writeFileSync(file("wrap-up-sent"), new Date().toISOString(), { flag: "wx" }); } catch { return; }
  try { writeFileSync(`${mailbox}.shim.tmp`, wrapUpMessage); renameSync(`${mailbox}.shim.tmp`, mailbox); } catch { /* The server's notice still shows it was due. */ }
});
const timeout = at(deadline, () => { noteStop(timeoutLabel); stop(); });
// The run's cost limit, as the server counts it (server/repo-limits.ts runCostExceeded), so it holds with no server running.
let spent = 0, overCost = false;
const dollars = amount => `$${amount.toFixed(2)}`;
const countUsage = event => {
  if (overCost || costLimit === null || event?.type !== "message_end") return;
  spent += messageUsage(event.message)?.cost ?? 0;
  if (spent - costLimit > 1e-8) { overCost = true; noteStop(`run cost limit of ${dollars(costLimit)} (spent ${dollars(spent)})`); stop(); }
};

// The event log. A write that fails or would pass the cap stops the run with that reason rather than dropping events.
let spooled = 0, spoolError = null;
const fail = reason => { spoolError ??= reason; noteStop(reason); stop(); };
const spool = line => {
  if (spoolError) return;
  const bytes = Buffer.from(`${line}\n`);
  if (spooled + bytes.length > SPOOL_MAX) return fail(`Pi's event log passed ${SPOOL_MAX / 1024 / 1024} MB`);
  try {
    // A write may take only part of the line; one that takes nothing means the log can't grow.
    for (let done = 0; done < bytes.length;) {
      const wrote = writeSync(log, bytes, done);
      if (wrote <= 0) throw new Error("no bytes written");
      done += wrote;
    }
    spooled += bytes.length;
  } catch (error) { fail(`Topiary could not write the run's event log: ${redact(error.message)}`); }
};
let text = "";
const flushText = () => {
  if (!text) return;
  spool(JSON.stringify({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: settlePending(text) } }));
  text = "";
};
const onLine = raw => {
  let event;
  // Not JSON: the reducer marks the stream invalid on any such line, so it gets one without the line's content.
  try { event = JSON.parse(raw); } catch { flushText(); spool("not json"); return; }
  const kept = spoolEvent(event);
  if (kept === undefined) return;
  countUsage(kept);
  const delta = kept?.type === "message_update" ? kept.assistantMessageEvent.delta : undefined;
  if (typeof delta !== "string") { flushText(); spool(JSON.stringify(redactValue(kept))); return; }
  const { safe, pending } = splitPending(text + delta);
  text = pending;
  if (safe) spool(JSON.stringify({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: safe } }));
};
let held = [], heldBytes = 0;
pi.stdout.on("data", chunk => {
  if (spoolError) return;
  held.push(chunk); heldBytes += chunk.length;
  if (chunk.indexOf(10) < 0) {
    if (heldBytes > LINE_MAX) { held = []; heldBytes = 0; fail("Pi event exceeded 500 MB"); }
    return;
  }
  const data = held.length === 1 ? chunk : Buffer.concat(held, heldBytes);
  let start = 0, end;
  while ((end = data.indexOf(10, start)) >= 0) { onLine(data.toString("utf8", start, end).replace(/\r$/, "")); start = end + 1; }
  held = start < data.length ? [data.subarray(start)] : [];
  heldBytes = data.length - start;
});

let errSafe = "", errPending = "", errChanged = false;
pi.stderr.setEncoding("utf8");
pi.stderr.on("data", chunk => {
  const { safe, pending } = splitPending(errPending + chunk);
  errPending = pending;
  errSafe = (errSafe + safe).slice(-STDERR_TAIL);
  errChanged = true;
});
const writeStderr = () => { if (errChanged) { errChanged = false; try { writeAtomic("stderr.log", redact(errSafe)); } catch { /* Directory gone. */ } } };
const stderrTimer = setInterval(writeStderr, 1000);

let exit, finished = false;
/** Once Pi's output is read and nothing of its group or the run's scope is left, records the exit. */
const finish = () => {
  if (finished) return;
  finished = true;
  flushText();
  errSafe = (errSafe + settlePending(errPending)).slice(-STDERR_TAIL); errPending = ""; errChanged = true;
  writeStderr();
  closeSync(log);
  // SIGKILL keeps going out until the group and scope are empty, since a run counts as over only then.
  const done = () => {
    if (group && signal(0)) { if (killAt && Date.now() >= killAt) signal("SIGKILL"); return; }
    clearInterval(waiting);
    try { writeAtomic("exit.json", signed("exit", { ...exit, ...(spoolError && { spoolError }) })); } catch { /* The run directory is gone; nobody is left to read it. */ }
    process.exit(0);
  };
  const waiting = setInterval(done, 200);
  done();
};
pi.on("error", error => { exit = { error: redact(error.message) }; finish(); });
pi.on("exit", (code, sig) => {
  exit = { code, signal: sig, exitedAt: Date.now() };
  // Pi is done: from here the run's deadline and wrap-up no longer apply, whatever cleanup takes (pi-exit.json tells the server).
  try { writeAtomic("pi-exit.json", signed("pi-exit", exit)); } catch { /* Directory gone. */ }
  clearInterval(watchdog); clearTimeout(wrapUp); clearTimeout(timeout); clearInterval(stderrTimer);
  // Tools Pi left running end with the run. One that left Pi's group and still holds its pipes can't keep it open.
  clearTimeout(killer); killer = undefined;
  if (signal("SIGTERM")) { killAt = Date.now() + graceMs; killer = setTimeout(() => signal("SIGKILL"), graceMs); }
  setTimeout(() => { pi.stdout.destroy(); pi.stderr.destroy(); finish(); }, graceMs + 2000).unref();
});
pi.on("close", finish);
