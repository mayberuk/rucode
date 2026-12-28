// oxlint-disable-next-line effecttsgo/node-builtin-import -- The receiver needs ECDH and AES-GCM to read the wire bytes.
import * as NodeCrypto from "node:crypto";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- A loopback receiver verifies the actual HTTP request and redirect handling.
import * as NodeHttp from "node:http";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

import { pushAddress, sendPush } from "./send.ts";
import { createVapidKeys } from "./vapid.ts";

it("limits the push service to HTTPS on the allowed provider hosts", () => {
  for (const endpoint of [
    "https://web.push.apple.com/subscription",
    "https://development.web.push.apple.com/subscription",
    "https://fcm.googleapis.com/fcm/send/subscription",
    "https://updates.push.services.mozilla.com/wpush/v2/subscription",
  ]) {
    expect(pushAddress(endpoint)?.href).toBe(endpoint);
  }
  for (const endpoint of [
    "http://web.push.apple.com/subscription",
    "https://web.push.apple.com:8443/subscription",
    "https://notpush.apple.com/subscription",
    "https://web.push.apple.com.example.org/",
    "https://web.push.apple.com@127.0.0.1/",
    "https://token@web.push.apple.com/",
    "https://[::1]/push",
  ]) {
    expect(pushAddress(endpoint)).toBeNull();
  }
});

it.live("POSTs only the encrypted notification and does not follow a push provider redirect", () =>
  Effect.gen(function* () {
    const requests: {
      method: string | undefined;
      path: string | undefined;
      headers: NodeHttp.IncomingHttpHeaders;
      body: Buffer;
    }[] = [];
    const server = yield* Effect.acquireRelease(
      Effect.promise(
        () =>
          new Promise<NodeHttp.Server>((resolve) => {
            const server = NodeHttp.createServer((request, response) => {
              const chunks: Buffer[] = [];
              request.on("data", (chunk: Buffer) => chunks.push(chunk));
              request.on("end", () => {
                requests.push({
                  method: request.method,
                  path: request.url,
                  headers: request.headers,
                  body: Buffer.concat(chunks),
                });
                if (request.url === "/redirect") response.writeHead(307, { Location: "/private" });
                else response.writeHead(201);
                response.end();
              });
            });
            server.listen(0, "127.0.0.1", () => resolve(server));
          }),
      ),
      (server) =>
        Effect.promise(
          () =>
            new Promise<void>((resolve) => {
              server.close(() => resolve());
              server.closeAllConnections();
            }),
        ),
    );
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("Expected a local port");
    const nativeFetch = yield* FetchHttpClient.Fetch;
    const fetch: typeof globalThis.fetch = (url, init) =>
      nativeFetch(`http://127.0.0.1:${address.port}${new URL(String(url)).pathname}`, init);
    const recipient = NodeCrypto.createECDH("prime256v1");
    const publicKey = recipient.generateKeys();
    const auth = Buffer.alloc(16, 5);
    const subscription = {
      endpoint: "https://web.push.apple.com/subscription",
      p256dh: publicKey.toString("base64url"),
      auth: auth.toString("base64url"),
    };
    const payload = {
      id: "card",
      workspace: "project",
      question: "Ship it?",
      path: "/desk/chief",
      why: "Keep this private",
      refs: ["private ref"],
    };
    const keys = createVapidKeys();
    const send = (endpoint: string, value = payload) =>
      sendPush({ ...subscription, endpoint }, value, keys).pipe(
        Effect.provideService(FetchHttpClient.Fetch, fetch),
      );
    expect(yield* send(subscription.endpoint)).toBe("sent");
    expect(yield* send("https://web.push.apple.com/redirect")).toBe("retry");
    expect(yield* send("https://127.0.0.1/private")).toBe("unsupported");
    expect(yield* send(subscription.endpoint, { ...payload, question: "😀".repeat(1200) })).toBe(
      "sent",
    );
    expect(requests.map(({ path }) => path)).toEqual([
      "/subscription",
      "/redirect",
      "/subscription",
    ]);
    const [first, , long] = requests;
    if (!first || !long) throw new Error("Missing push request");
    expect(first.method).toBe("POST");
    expect(first.headers).toMatchObject({
      authorization: expect.stringMatching(/^vapid t=[^,]+, k=[\w-]+$/),
      "content-encoding": "aes128gcm",
      "content-type": "application/octet-stream",
    });
    expect(first.headers.ttl).toBe("21600");

    const senderKey = first.body.subarray(21, 86);
    const sharedSecret = recipient.computeSecret(senderKey);
    const info = Buffer.concat([Buffer.from("WebPush: info\0"), publicKey, senderKey]);
    const inputKey = Buffer.from(NodeCrypto.hkdfSync("sha256", sharedSecret, auth, info, 32));
    const salt = first.body.subarray(0, 16);
    const key = Buffer.from(
      NodeCrypto.hkdfSync("sha256", inputKey, salt, "Content-Encoding: aes128gcm\0", 16),
    );
    const nonce = Buffer.from(
      NodeCrypto.hkdfSync("sha256", inputKey, salt, "Content-Encoding: nonce\0", 12),
    );
    const decipher = NodeCrypto.createDecipheriv("aes-128-gcm", key, nonce);
    decipher.setAuthTag(first.body.subarray(-16));
    const plain = Buffer.concat([decipher.update(first.body.subarray(86, -16)), decipher.final()]);
    expect(plain.at(-1)).toBe(2);
    expect(JSON.parse(plain.subarray(0, -1).toString())).toEqual({
      id: "card",
      workspace: "project",
      question: "Ship it?",
      path: "/desk/chief",
    });
    expect(long.body.byteLength).toBeLessThanOrEqual(4096);
  }),
);
