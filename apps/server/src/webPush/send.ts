import type { ChiefPushSubscribeInput } from "@t3tools/contracts/chief";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

import { encryptPush } from "./encrypt.ts";
import { vapidHeader } from "./vapid.ts";

export interface PushPayload {
  readonly id: string;
  readonly workspace: string | null;
  readonly question: string;
  readonly path: string;
}

export function pushAddress(endpoint: string): URL | null {
  if (/[\s\\#]/.test(endpoint)) return null;
  const url = URL.parse(endpoint);
  if (url?.protocol !== "https:" || url.username || url.password || url.port) return null;
  const host = url.hostname;
  return host.endsWith(".push.apple.com") ||
    host === "fcm.googleapis.com" ||
    host === "updates.push.services.mozilla.com"
    ? url
    : null;
}

const encode = new TextEncoder();
const vapidSubject = "mailto:security@t3.codes";
const pushLifetimeSeconds = 6 * 60 * 60;
// RFC 8291 section 4 reserves 103 bytes of a 4096-byte message for the encryption record.
const maxPlaintextBytes = 3993;

function encodePayload({ id, workspace, question, path }: PushPayload) {
  const serialize = (question: string) =>
    encode.encode(JSON.stringify({ id, workspace, question, path }));
  const full = serialize(question);
  if (full.byteLength <= maxPlaintextBytes) return full;
  let remaining = maxPlaintextBytes - serialize("").byteLength;
  if (remaining < 0) throw new Error("Web Push payload metadata is too large");
  let shortened = "";
  for (const character of question) {
    remaining -= encode.encode(JSON.stringify(character)).byteLength - 2;
    if (remaining < 0) break;
    shortened += character;
  }
  return serialize(shortened);
}

export const sendPush = Effect.fn("WebPush.send")(function* (
  subscription: ChiefPushSubscribeInput,
  payload: PushPayload,
  keys: { readonly publicKey: string; readonly privateKey: string },
) {
  const { endpoint, p256dh, auth } = subscription;
  const url = pushAddress(endpoint);
  if (url === null) return "unsupported" as const;
  const fetch = yield* FetchHttpClient.Fetch;
  const now = yield* Clock.currentTimeMillis;

  // The endpoint and VAPID header are credentials. Keep them out of HTTP client traces and errors.
  const status = yield* Effect.tryPromise({
    try: async (signal) => {
      const response = await fetch(url, {
        method: "POST",
        redirect: "manual",
        signal,
        headers: {
          Authorization: vapidHeader({ endpoint: url.href, subject: vapidSubject, ...keys, now }),
          "Content-Encoding": "aes128gcm",
          "Content-Type": "application/octet-stream",
          TTL: String(pushLifetimeSeconds),
        },
        body: Uint8Array.from(encryptPush({ payload: encodePayload(payload), p256dh, auth })),
      });
      await response.body?.cancel().catch(() => undefined);
      return response.status;
    },
    catch: () => "retry" as const,
  }).pipe(
    Effect.timeout("15 seconds"),
    Effect.orElseSucceed(() => 0),
  );

  if (status === 404 || status === 410) return "gone" as const;
  if (status >= 200 && status < 300) return "sent" as const;
  return "retry" as const;
});
