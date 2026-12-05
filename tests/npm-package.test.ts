import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";

async function freePort(): Promise<number> {
  const listener = createServer();
  await new Promise<void>(resolve => listener.listen(0, "127.0.0.1", resolve));
  const address = listener.address();
  if (!address || typeof address === "string") throw new Error("No test port");
  await new Promise<void>(resolve => listener.close(() => resolve()));
  return address.port;
}

async function answering(url: string, child: ChildProcess, output: () => string): Promise<void> {
  const backstop = Date.now() + 60_000;
  while (true) {
    try { if ((await fetch(`${url}/api/status`)).ok) return; } catch { /* not listening yet */ }
    if (child.exitCode !== null || child.signalCode !== null) throw new Error(`serve exited before the server answered: ${output()}`);
    if (Date.now() > backstop) throw new Error(`The server did not answer within 60 seconds: ${output()}`);
    await new Promise(resolve => setTimeout(resolve, 50));
  }
}

test("the npm package serves the board and API with no TypeScript, Vite or dependencies", async () => {
  // Real paths, since the CLI reports what process.cwd() sees (/private/var on macOS, not /var).
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "topiary-npm-package-")));
  const pkg = join(dir, "package");
  const { buildPackage } = await import(new URL("../scripts/package.mjs", import.meta.url).href);
  const manifest = await buildPackage(pkg);
  const home = join(dir, "home");
  const port = await freePort();
  // Every command runs from here, with a relative data directory, as `npx` does from wherever you are.
  const work = join(dir, "work");
  mkdirSync(work);
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home, TOPIARY_DATA_DIR: "board-data", TOPIARY_PORT: String(port), TOPIARY_HOST: "", TOPIARY_ALLOWED_HOSTS: "" };
  delete env.TOPIARY_URL;
  delete env.TOPIARY_SERVE_UI;
  const cli = join(pkg, manifest.bin.topiary);
  let child: ChildProcess | undefined;
  try {
    // Node won't strip types under node_modules, and npx would install any dependency, so the package carries neither.
    // The npm name the operator publishes under; the command stays topiary.
    assert.equal(manifest.name, "@aglowinthefield/alice");
    assert.equal(JSON.parse(readFileSync(join(pkg, "package.json"), "utf8")).name, "@aglowinthefield/alice");
    assert.deepEqual(Object.keys(manifest.bin), ["topiary"]);
    const files = readdirSync(pkg, { recursive: true, encoding: "utf8" });
    assert.deepEqual(files.filter(file => /\.tsx?$/.test(file)), []);
    assert.equal(manifest.dependencies, undefined);
    assert.ok(files.includes(join("dist", "index.html")) && files.includes(join("server", "index.mjs")) && files.includes(join("scripts", "pi-wrap-up.mjs")));
    assert.match(readFileSync(cli, "utf8"), /^#!\/usr\/bin\/env node\n/);

    // Off a terminal, topiary alone still prints the overview, so a script never starts a server by accident.
    const bare = spawnSync(process.execPath, [cli], { cwd: work, env, encoding: "utf8" });
    assert.equal(bare.status, 0, bare.stderr);
    assert.match(bare.stdout, /Usage {2}topiary <command>/);
    // The service runs a Git checkout; the package says so rather than writing units that run npm start.
    const install = spawnSync(process.execPath, [cli, "service", "install"], { cwd: work, env, encoding: "utf8" });
    assert.equal(install.status, 1);
    assert.match(install.stderr, process.platform === "win32" ? /supports Linux/ : /runs a Git checkout of Topiary/);

    let output = "";
    child = spawn(process.execPath, [cli, "serve"], { cwd: work, env, stdio: ["ignore", "pipe", "pipe"] });
    child.stdout!.on("data", chunk => { output += chunk; });
    child.stderr!.on("data", chunk => { output += chunk; });
    const url = `http://127.0.0.1:${port}`;
    await answering(url, child, () => output);
    // Migrations ran from the bundle, and a package reports its version without a commit or Git updates.
    const status = await (await fetch(`${url}/api/status`)).json();
    assert.equal(status.version, manifest.version);
    assert.equal(status.commit, null);
    assert.equal(status.updates, null);
    assert.deepEqual(await (await fetch(`${url}/api/boards`)).json(), []);
    // The server serves the UI without TOPIARY_SERVE_UI, and client routes fall back to index.html.
    const page = await fetch(`${url}/board/abc`);
    assert.equal(page.status, 200);
    assert.equal(page.headers.get("content-type"), "text/html");
    const html = await page.text();
    const script = html.match(/<script type="module"[^>]* src="([^"]+)"/)?.[1];
    assert.ok(script, html);
    const asset = await fetch(`${url}${script}`);
    assert.equal(asset.status, 200);
    assert.equal(asset.headers.get("content-type"), "text/javascript");
    // A directory under dist is not a file to send: it gets the app like any client route, and the server keeps answering.
    for (const path of ["/assets", "/assets/"]) {
      const response = await fetch(`${url}${path}`);
      assert.equal(response.status, 200, path);
      assert.equal(response.headers.get("content-type"), "text/html", path);
    }
    assert.equal((await fetch(`${url}/api/status`)).status, 200);
    assert.equal(child.exitCode, null, output);

    // The relative data directory is the invocation directory's, so backup finds the database serve opened.
    const database = join(work, "board-data", "topiary.sqlite");
    assert.ok(existsSync(database), output);
    assert.equal(existsSync(join(pkg, "board-data")), false, "nothing lands in the package's own directory");
    const backup = spawnSync(process.execPath, [cli, "backup"], { cwd: work, env, encoding: "utf8" });
    assert.equal(backup.status, 0, backup.stderr);
    const copy = backup.stdout.trim();
    assert.equal(copy.startsWith(join(work, "board-data", "backups") + sep), true, copy);
    assert.ok(existsSync(copy));

    // A second serve finds the running server and leaves it alone.
    const again = spawnSync(process.execPath, [cli, "serve"], { cwd: work, env, encoding: "utf8" });
    assert.equal(again.status, 0, again.stderr);
    assert.match(again.stdout, new RegExp(`already running at ${url}/`));
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) {
      const exited = new Promise(resolve => child!.once("exit", resolve));
      child.kill("SIGTERM");
      await exited;
    }
    rmSync(dir, { recursive: true, force: true });
  }
});
