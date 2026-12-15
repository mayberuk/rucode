import * as Hash from "effect/Hash";

export function browserTestApiPort(
  env: Record<string, string | undefined>,
  checkoutDir: string,
): number {
  const leased = Number(env.AIRSPACE_PORT_BASE_WEB_BROWSER_API);
  if (Number.isInteger(leased) && leased >= 1024 && leased <= 65535) return leased;
  // Hash checkout paths to ports 20000-23999; Vitest's fixed port collides under inherited strictPort.
  // Stay below ephemeral ranges: Windows reserves Hyper-V/WSL blocks there and EACCES is not skipped.
  return 20_000 + ((Hash.string(checkoutDir) >>> 0) % 4_000);
}
