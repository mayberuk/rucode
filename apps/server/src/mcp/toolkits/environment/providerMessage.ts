import type { ServerProvider } from "@t3tools/contracts";
import { scrubFeedback } from "@t3tools/shared/telemetryScrub";

const ENDPOINTS = [
  /\b[a-z][a-z0-9+.-]*:\/\/[^\s"'`<>]*[^\s"'`<>.,;:)]/giu,
  // The form network errors use, such as `ECONNREFUSED ::1:4096`.
  /(?:\b(?:localhost|[a-z0-9-]+(?:\.[a-z0-9-]+)+)|\[[0-9a-f:.]+\]|(?<![\w:])::1):\d+\b/giu,
];

/** A provider's own words, which can quote the server it calls, or a key that server refused. */
export const maskedProviderMessage = ({ message, auth }: ServerProvider): string | undefined => {
  if (message === undefined) return undefined;
  const endpoint = auth.endpoint === undefined ? null : URL.parse(auth.endpoint);
  return scrubFeedback(
    ENDPOINTS.reduce((text, pattern) => text.replaceAll(pattern, "[address]"), message),
    endpoint === null ? [] : [endpoint.host, endpoint.hostname],
  );
};
