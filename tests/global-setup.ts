import { createServer, type ViteDevServer } from "vite";

// `npm run test:ui` starts one Vite dev server for every UI test file to share (see tests/vite.ts). When each file started
// its own, four cold servers at once, each transforming the app and running Tailwind, pushed page loads on a 3-core
// macOS runner past their timeouts. Warming up main.tsx transforms the app before the first page asks for it.
let server: ViteDevServer | undefined;

export async function globalSetup() {
  server = await createServer({ server: { port: 0, strictPort: false, warmup: { clientFiles: ["./src/main.tsx"] } } });
  await server.listen();
  process.env.TOPIARY_TEST_VITE_URL = server.resolvedUrls!.local[0];
}

export async function globalTeardown() {
  await server?.close();
}
