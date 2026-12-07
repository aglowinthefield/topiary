import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Socket } from "node:net";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { startServer } from "./server.js";

const preload = (path: string) =>
  [process.env.NODE_OPTIONS, `--import=${pathToFileURL(path).href}`]
    .filter(Boolean)
    .join(" ");
const kill = (pid: number) => {
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    /* Already gone. */
  }
};

test("a server exit rejects startup with stderr even when a descendant inherits the pipe", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "topiary-start-exit-")),
    data = join(home, "data");
  const pidFile = join(home, "descendant.pid"),
    fixture = join(home, "inherited-stderr.mjs");
  mkdirSync(data, { recursive: true });
  const db = new DatabaseSync(join(data, "topiary.sqlite"));
  db.exec("PRAGMA user_version = 999");
  db.close();
  writeFileSync(
    fixture,
    `import { spawn } from "node:child_process";
import { appendFileSync } from "node:fs";
// The descendant must not inherit NODE_OPTIONS: it would preload this file too and spawn another, a chain that
// outlives the test (12 idle node processes leaked per run). Every process that preloads it records its
// descendant, since more than one may.
const descendant = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: ["ignore", "ignore", "inherit"], env: { ...process.env, NODE_OPTIONS: "" } });
appendFileSync(${JSON.stringify(pidFile)}, descendant.pid + "\\n");
console.error("startup stderr sentinel");
`,
  );
  t.after(() => {
    if (existsSync(pidFile)) for (const pid of readFileSync(pidFile, "utf8").split("\n").filter(Boolean)) kill(Number(pid));
    rmSync(home, { recursive: true, force: true });
  });

  await assert.rejects(
    startServer({
      HOME: home,
      TOPIARY_DATA_DIR: data,
      NODE_OPTIONS: preload(fixture),
    }),
    (error: Error) => {
      assert.match(error.message, /exited with 1/);
      assert.match(error.message, /startup stderr sentinel/);
      assert.match(error.message, /schema version 999/);
      return true;
    },
  );
  assert.ok(
    existsSync(pidFile),
    "the descendant outlived the server and still owns its stderr",
  );
});

test("cancelling a test process stops a server that never reports readiness", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "topiary-start-cancel-")),
    fixture = join(home, "no-ipc-ready.mjs");
  const sockets = new Set<Socket>();
  let ready!: (value: { pid: number; socket: Socket }) => void;
  const notified = new Promise<{ pid: number; socket: Socket }>((resolve) => {
    ready = resolve;
  });
  const control = createServer((socket) => {
    sockets.add(socket);
    // Windows resets the connection of a process that is ended, which arrives as ECONNRESET before the close.
    socket.on("error", (error: NodeJS.ErrnoException) => {
      if (error.code !== "ECONNRESET") throw error;
    });
    socket.on("close", () => sockets.delete(socket));
    socket.once("data", (chunk) => {
      const message = JSON.parse(chunk.toString()) as {
        type: string;
        pid: number;
      };
      if (message.type === "listening") ready({ pid: message.pid, socket });
    });
  });
  await new Promise<void>((resolve) => control.listen(0, "127.0.0.1", resolve));
  const controlPort = (control.address() as AddressInfo).port;
  writeFileSync(
    fixture,
    `import { createConnection } from "node:net";
process.send = message => {
  if (message?.type !== "listening") return;
  const socket = createConnection({ host: "127.0.0.1", port: Number(process.env.TOPIARY_TEST_CONTROL_PORT) }, () => {
    socket.write(JSON.stringify({ type: "listening", pid: process.pid }));
  });
};
`,
  );
  const helper = pathToFileURL(join(process.cwd(), "tests", "server.ts")).href;
  const script = `import { startServer } from ${JSON.stringify(helper)};
process.on("message", () => process.exit(0));
await startServer({
  HOME: ${JSON.stringify(home)},
  TOPIARY_DATA_DIR: ${JSON.stringify(join(home, "data"))},
  TOPIARY_TEST_CONTROL_PORT: ${JSON.stringify(String(controlPort))},
  NODE_OPTIONS: ${JSON.stringify(preload(fixture))}
});
`;
  const harness = spawn(
    process.execPath,
    ["--import", "tsx", "--input-type=module", "--eval", script],
    {
      cwd: process.cwd(),
      env: process.env,
      stdio: ["ignore", "ignore", "pipe", "ipc"],
    },
  );
  let stderr = "";
  harness.stderr?.on("data", (chunk) => {
    stderr += chunk.toString();
  });
  let serverPid = 0;
  t.after(async () => {
    harness.kill("SIGKILL");
    if (serverPid) kill(serverPid);
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => control.close(() => resolve()));
    rmSync(home, { recursive: true, force: true });
  });

  const failed = new Promise<never>((_, reject) =>
    harness.once("exit", (code, signal) =>
      reject(
        new Error(`start harness exited early (${signal ?? code}): ${stderr}`),
      ),
    ),
  );
  const { pid, socket } = await Promise.race([notified, failed]);
  serverPid = pid;
  const serverClosed = new Promise<void>((resolve) =>
    socket.once("close", resolve),
  );
  harness.send("cancel");
  await once(harness, "close");
  await serverClosed;
});
