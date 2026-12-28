// oxlint-disable-next-line effecttsgo/node-builtin-import -- Effect's Crypto has no EC key generation or signing.
import * as NodeCrypto from "node:crypto";

const COORDINATE_BYTES = 32;
const TOKEN_LIFETIME_SECONDS = 12 * 60 * 60;

export function createVapidKeys(): { publicKey: string; privateKey: string } {
  const pair = NodeCrypto.createECDH("prime256v1");
  const publicKey = pair.generateKeys();
  const scalar = pair.getPrivateKey();
  const privateKey = Buffer.alloc(COORDINATE_BYTES);
  privateKey.set(scalar, COORDINATE_BYTES - scalar.byteLength);
  return {
    publicKey: publicKey.toString("base64url"),
    privateKey: privateKey.toString("base64url"),
  };
}

export function vapidHeader(input: {
  endpoint: string;
  subject: string;
  publicKey: string;
  privateKey: string;
  /** Unix time in milliseconds. */
  now: number;
}): string {
  const endpoint = URL.parse(input.endpoint);
  if (endpoint?.protocol !== "https:") throw new Error("Invalid Web Push endpoint");

  const publicKey = Buffer.from(input.publicKey, "base64url");
  const privateKey = Buffer.from(input.privateKey, "base64url");
  if (
    publicKey.byteLength !== 1 + 2 * COORDINATE_BYTES ||
    publicKey[0] !== 4 ||
    privateKey.byteLength !== COORDINATE_BYTES
  ) {
    throw new Error("Invalid Web Push signing key");
  }
  const key = NodeCrypto.createPrivateKey({
    format: "jwk",
    key: {
      kty: "EC",
      crv: "P-256",
      x: publicKey.subarray(1, 1 + COORDINATE_BYTES).toString("base64url"),
      y: publicKey.subarray(1 + COORDINATE_BYTES).toString("base64url"),
      d: privateKey.toString("base64url"),
    },
  });

  const header = Buffer.from(JSON.stringify({ typ: "JWT", alg: "ES256" })).toString("base64url");
  const claims = Buffer.from(
    JSON.stringify({
      aud: endpoint.origin,
      exp: Math.floor(input.now / 1000) + TOKEN_LIFETIME_SECONDS,
      sub: input.subject,
    }),
  ).toString("base64url");
  const token = `${header}.${claims}`;
  const signature = NodeCrypto.sign("sha256", Buffer.from(token), {
    key,
    dsaEncoding: "ieee-p1363",
  });
  return `vapid t=${token}.${signature.toString("base64url")}, k=${publicKey.toString("base64url")}`;
}
