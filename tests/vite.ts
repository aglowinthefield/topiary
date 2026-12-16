import { createServer as createViteServer, type InlineConfig, type ViteDevServer } from "vite";

export type { ViteDevServer } from "vite";

/**
 * UI tests import `createServer` from here instead of "vite". Under `npm run test:ui` it returns the one dev server that
 * tests/global-setup.ts started for the whole run, and the test's `listen` and `close` do nothing. A file run on its
 * own gets its own server, as before. A test that reloads modules or needs its own config imports from "vite".
 */
export async function createServer(config?: InlineConfig): Promise<ViteDevServer> {
  const shared = process.env.TOPIARY_TEST_VITE_URL;
  if (!shared) return createViteServer(config);
  const { hostname, port } = new URL(shared);
  const server = {
    resolvedUrls: { local: [shared], network: [] },
    httpServer: { address: () => ({ address: hostname, family: "IPv4", port: Number(port) }) },
    listen: async () => server,
    close: async () => {},
  };
  return server as unknown as ViteDevServer;
}
