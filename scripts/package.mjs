#!/usr/bin/env node
// Build the npm package: npm run package
// Writes build/package (the built UI, the server and the CLI, each bundled into one file, so nothing needs tsx, Vite or
// any dependency at run time) and packs it into build/aglowinthefield-alice-<version>.tgz. It never publishes;
// CONTRIBUTING.md has the publish step.
import { build as bundle } from "esbuild";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build as buildUi } from "vite";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

// server/migration-files.ts lists its directory at run time, and a bundle has no copy of it, so import each file instead.
const staticMigrations = {
  name: "static-migrations",
  setup(build) {
    build.onLoad({ filter: /[\\/]server[\\/]migration-files\.ts$/ }, () => {
      const files = readdirSync(join(root, "server", "migrations"));
      const entries = files.map(file => `  ${JSON.stringify(file)}: () => import(${JSON.stringify(`./migrations/${file}`)}),`);
      return { loader: "ts", resolveDir: join(root, "server"), contents: `export const migrationFiles = {\n${entries.join("\n")}\n};\n` };
    });
  },
};

/**
 * Writes the package into `out`. The bundles keep the checkout's layout (server/index.mjs, scripts/topiary.mjs), so
 * paths the code builds from its own location, like the CLI and the pi-wrap-up extension, hold in both.
 */
export async function buildPackage(out = join(root, "build", "package")) {
  rmSync(out, { recursive: true, force: true });
  const source = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  // Straight into the package, so a server running this checkout keeps serving its own dist.
  await buildUi({ root, logLevel: "warn", build: { outDir: join(out, "dist"), emptyOutDir: true } });
  await bundle({
    absWorkingDir: root,
    entryPoints: { "server/index": "server/index.ts", "scripts/topiary": "scripts/topiary.mjs" },
    outdir: out, outExtension: { ".js": ".mjs" },
    bundle: true, platform: "node", format: "esm", target: "node24", logLevel: "warning",
    // web-push and its dependencies are CommonJS, which loads Node's built-ins with require.
    banner: { js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);' },
    plugins: [staticMigrations],
  });
  copyFileSync(join(root, "scripts", "pi-wrap-up.mjs"), join(out, "scripts", "pi-wrap-up.mjs"));
  for (const file of ["README.md", "LICENSE", "CHANGELOG.md"]) copyFileSync(join(root, file), join(out, file));
  const manifest = {
    name: "@aglowinthefield/alice",
    version: source.version,
    description: "A local kanban board that hands coding tasks to Pi agents, one Git worktree per card.",
    license: source.license,
    type: "module",
    bin: { topiary: "scripts/topiary.mjs" },
    engines: source.engines,
    repository: { type: "git", url: "git+https://github.com/aglowinthefield/topiary.git" },
    homepage: "https://github.com/aglowinthefield/topiary#readme",
    bugs: "https://github.com/aglowinthefield/topiary/issues",
  };
  writeFileSync(join(out, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const out = join(root, "build", "package");
  const { name, version } = await buildPackage(out);
  mkdirSync(dirname(out), { recursive: true });
  execFileSync("npm", ["pack", "--pack-destination", dirname(out)], { cwd: out, stdio: "inherit", shell: process.platform === "win32" });
  const tarball = join(dirname(out), `${name.replace("@", "").replace("/", "-")}-${version}.tgz`);
  console.log(`\nBuilt ${name}@${version} in ${out}\nTry it: npx --yes --package ${tarball} topiary\nPublish it: npm publish ${tarball} --access public`);
}
