// oxlint-disable-next-line effecttsgo/node-builtin-import -- Effect's Crypto has no ECDH, HKDF or AES-GCM.
import * as NodeCrypto from "node:crypto";

const SALT_BYTES = 16;
const PUBLIC_KEY_BYTES = 65;
const TAG_BYTES = 16;

export function encryptPush(input: {
  payload: Uint8Array;
  p256dh: string;
  auth: string;
  salt?: Uint8Array;
  localKey?: { publicKey: Uint8Array; privateKey: Uint8Array };
}): Uint8Array {
  const salt = input.salt ?? NodeCrypto.randomBytes(SALT_BYTES);
  const recipientKey = Buffer.from(input.p256dh, "base64url");
  const auth = Buffer.from(input.auth, "base64url");
  if (salt.byteLength !== SALT_BYTES) throw new Error("Invalid Web Push salt");
  if (auth.byteLength !== 16) throw new Error("Invalid Web Push auth secret");
  if (recipientKey.byteLength !== PUBLIC_KEY_BYTES || recipientKey[0] !== 4) {
    throw new Error("Invalid Web Push recipient key");
  }

  const sender = NodeCrypto.createECDH("prime256v1");
  if (input.localKey) sender.setPrivateKey(input.localKey.privateKey);
  else sender.generateKeys();
  const senderKey = sender.getPublicKey();
  if (input.localKey && !senderKey.equals(input.localKey.publicKey)) {
    throw new Error("Invalid Web Push sender key pair");
  }

  const secret = sender.computeSecret(recipientKey);
  const keyInfo = Buffer.concat([Buffer.from("WebPush: info\0"), recipientKey, senderKey]);
  const material = Buffer.from(NodeCrypto.hkdfSync("sha256", secret, auth, keyInfo, 32));
  const key = Buffer.from(
    NodeCrypto.hkdfSync("sha256", material, salt, "Content-Encoding: aes128gcm\0", 16),
  );
  const nonce = Buffer.from(
    NodeCrypto.hkdfSync("sha256", material, salt, "Content-Encoding: nonce\0", 12),
  );

  const plaintext = Buffer.concat([input.payload, Buffer.of(2)]);
  const cipher = NodeCrypto.createCipheriv("aes-128-gcm", key, nonce, { authTagLength: TAG_BYTES });
  const header = Buffer.alloc(SALT_BYTES + 4 + 1);
  header.set(salt);
  // RFC 8291 section 4 requires the final record to be shorter than the declared record size.
  header.writeUInt32BE(Math.max(4096, plaintext.byteLength + TAG_BYTES + 1), SALT_BYTES);
  header[SALT_BYTES + 4] = senderKey.byteLength;

  return Buffer.concat([
    header,
    senderKey,
    cipher.update(plaintext),
    cipher.final(),
    cipher.getAuthTag(),
  ]);
}
