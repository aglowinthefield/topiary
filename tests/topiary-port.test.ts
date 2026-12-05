import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../scripts/topiary.mjs", import.meta.url));
const message = /TOPIARY_PORT must be a port number from 0 to 65535/;

test("a malformed TOPIARY_PORT fails before the CLI connects anywhere (server/I3)", async t => {
  // If the CLI built its URL from `1@127.0.0.1:<stub>`, the stub would be the host it reached.
  let requests = 0;
  const stub = createServer((_req, res) => { requests++; res.end("{}"); });
  await new Promise<void>(resolve => stub.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>(resolve => stub.close(() => resolve())));
  const stubPort = (stub.address() as { port: number }).port;
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.TOPIARY_URL;
  for (const value of [`1@127.0.0.1:${stubPort}`, `${stubPort}/x`, "abc", "", "70000"])
    for (const command of [["serve"], ["boards"], ["open", "--print"]]) {
      const result = spawnSync(process.execPath, [cli, ...command], { env: { ...env, TOPIARY_PORT: value }, encoding: "utf8" });
      assert.equal(result.status, 1, `${command[0]} with ${JSON.stringify(value)}: ${result.stdout}`);
      assert.match(result.stderr, message);
    }
  assert.equal(requests, 0);
});

test("the server refuses a malformed TOPIARY_PORT before it takes the data directory's lock", t => {
  const home = mkdtempSync(join(tmpdir(), "topiary-port-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const data = join(home, "data");
  const result = spawnSync(process.execPath, ["--import", "tsx", "server/index.ts"], {
    env: { ...process.env, HOME: home, USERPROFILE: home, TOPIARY_DATA_DIR: data, TOPIARY_PORT: "4317@example.com", TOPIARY_HOST: "", TOPIARY_ALLOWED_HOSTS: "" },
    encoding: "utf8", timeout: 60_000,
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, message);
  assert.equal(existsSync(join(data, "server.lock")), false);
});
