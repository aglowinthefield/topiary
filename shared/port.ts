/**
 * `TOPIARY_PORT` as a number, 4317 when unset. The server takes 0 as any free port. Anything but digits throws, since
 * the CLI and the server build URLs from it and a value like `1@example.com` would change the host (server/I3).
 */
export function configuredPort(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.TOPIARY_PORT ?? "4317";
  if (!/^\d{1,5}$/.test(raw) || Number(raw) > 65535)
    throw new Error(
      `TOPIARY_PORT must be a port number from 0 to 65535, not ${JSON.stringify(raw)}`,
    );
  return Number(raw);
}
