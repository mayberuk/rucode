// oxlint-disable-next-line effecttsgo/node-builtin-import -- Verify the token with Node's independent public-key API.
import * as NodeCrypto from "node:crypto";
import { describe, expect, it } from "vite-plus/test";

import { createVapidKeys, vapidHeader } from "./vapid.ts";

describe("vapidHeader", () => {
  it("signs the origin, contact and 12-hour expiry with the advertised key", () => {
    const keys = createVapidKeys();
    const header = vapidHeader({
      ...keys,
      endpoint: "https://push.example.net:8443/v1/subscriptions/example?channel=chief",
      subject: "mailto:push@example.com",
      now: 1_800_000_000_999,
    });
    const match = /^vapid t=([\w-]+)\.([\w-]+)\.([\w-]+), k=([\w-]+)$/.exec(header);
    if (!match) throw new Error("Expected an RFC 8292 authorization header");
    const [, encodedHeader = "", encodedClaims = "", encodedSignature = "", advertisedKey = ""] =
      match;
    const publicKey = Buffer.from(advertisedKey, "base64url");
    const signature = Buffer.from(encodedSignature, "base64url");

    expect(advertisedKey).toBe(keys.publicKey);
    expect(publicKey).toHaveLength(65);
    expect(publicKey[0]).toBe(4);
    expect(Buffer.from(keys.privateKey, "base64url")).toHaveLength(32);
    expect(JSON.parse(Buffer.from(encodedHeader, "base64url").toString())).toEqual({
      alg: "ES256",
      typ: "JWT",
    });
    expect(JSON.parse(Buffer.from(encodedClaims, "base64url").toString())).toEqual({
      aud: "https://push.example.net:8443",
      exp: 1_800_043_200,
      sub: "mailto:push@example.com",
    });
    expect(signature).toHaveLength(64);
    const key = NodeCrypto.createPublicKey({
      format: "jwk",
      key: {
        kty: "EC",
        crv: "P-256",
        x: publicKey.subarray(1, 33).toString("base64url"),
        y: publicKey.subarray(33).toString("base64url"),
      },
    });
    expect(
      NodeCrypto.verify(
        "sha256",
        Buffer.from(`${encodedHeader}.${encodedClaims}`),
        { key, dsaEncoding: "ieee-p1363" },
        signature,
      ),
    ).toBe(true);
  });

  it("generates independent signing keys", () => {
    const first = createVapidKeys();
    const second = createVapidKeys();
    expect(first.publicKey).not.toBe(second.publicKey);
    expect(first.privateKey).not.toBe(second.privateKey);
  });

  it("rejects a malformed signing key", () => {
    const keys = createVapidKeys();
    expect(() =>
      vapidHeader({
        ...keys,
        privateKey: "AA",
        endpoint: "https://push.example.net/subscription",
        subject: "mailto:push@example.com",
        now: 1_800_000_000_999,
      }),
    ).toThrow("Invalid Web Push signing key");
  });

  it("rejects an endpoint without an HTTPS origin", () => {
    expect(() =>
      vapidHeader({
        ...createVapidKeys(),
        endpoint: "file:///subscription",
        subject: "mailto:push@example.com",
        now: 1_800_000_000_999,
      }),
    ).toThrow("Invalid Web Push endpoint");
  });
});
