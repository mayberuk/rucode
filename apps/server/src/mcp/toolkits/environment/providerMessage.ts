import type { ServerProvider } from "@t3tools/contracts/server";
import { scrubFeedback } from "@t3tools/shared/telemetryScrub";

const ADDRESSES = [
  /\b[a-z][a-z0-9+.-]*:\/\/[^\s"'`<>]*[^\s"'`<>.,;:)]/giu,
  // The bare forms network errors use, such as `ECONNREFUSED ::1:4096`.
  /\b(?:localhost|(?:\d{1,3}\.){3}\d{1,3})(?::\d+)?\b/giu,
  /\[[0-9a-f.]*:[0-9a-f:.]*\](?::\d+)?|(?<![\w:])::1(?::\d+)?\b/giu,
  /\b(?:[a-z0-9-]+\.)+[a-z]{2,}:\d+\b/giu,
  /(?<=\b(?:ENOTFOUND|EAI_AGAIN|connect to host|host:) +)[a-z0-9_-]+(?:\.[a-z0-9_-]+)*/giu,
  // Listed endings only, so `settings.json` and `auth.status` stay. Emails are left to the scrubber.
  /(?<![\w-]\.?|@[\w.-]*)(?:[a-z0-9-]+\.)+(?:com|net|org|io|ai|dev|app|cloud|co|internal|local|localdomain|lan|corp|intra|svc|arpa|example|test|invalid)(?![\w-]|\.\w)/giu,
];

/** A provider's own words, which can quote the server it calls, or a key that server refused. */
export const maskedProviderMessage = ({ message, auth }: ServerProvider): string | undefined => {
  if (message === undefined) return undefined;
  const endpoint = auth.endpoint === undefined ? null : URL.parse(auth.endpoint);
  return scrubFeedback(
    ADDRESSES.reduce((text, address) => text.replaceAll(address, "[address]"), message),
    endpoint === null ? [] : [endpoint.host, endpoint.hostname],
  );
};
