import { describe, expect, it } from "vite-plus/test";

import { encryptPush } from "./encrypt.ts";

const example = {
  payload: Buffer.from("When I grow up, I want to be a watermelon"),
  p256dh: "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
  auth: "BTBZMqHH6r4Tts7J_aSIgg",
  salt: Buffer.from("DGv6ra1nlYgDCS1FRnbzlw", "base64url"),
  localKey: {
    publicKey: Buffer.from(
      "BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8",
      "base64url",
    ),
    privateKey: Buffer.from("yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw", "base64url"),
  },
};

describe("encryptPush", () => {
  it("matches the complete encrypted body in RFC 8291 section 5", () => {
    const expected =
      "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27ml" +
      "mlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPT" +
      "pK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN";
    expect(Buffer.from(encryptPush(example)).toString("base64url")).toBe(expected);
  });

  it("uses a fresh salt and sender key for each live message", () => {
    const { p256dh, auth } = example;
    const payload = Buffer.from("Chief");
    const first = Buffer.from(encryptPush({ payload, p256dh, auth }));
    const second = Buffer.from(encryptPush({ payload, p256dh, auth }));

    expect(first).toHaveLength(108);
    expect(second).toHaveLength(108);
    expect(first.readUInt32BE(16)).toBe(4096);
    expect(second.readUInt32BE(16)).toBe(4096);
    expect(first.subarray(20, 22)).toEqual(Buffer.from([65, 4]));
    expect(second.subarray(20, 22)).toEqual(Buffer.from([65, 4]));
    expect(first.subarray(0, 16)).not.toEqual(second.subarray(0, 16));
    expect(first.subarray(21, 86)).not.toEqual(second.subarray(21, 86));
  });

  it.each([
    { name: "short salt", input: { salt: new Uint8Array(15) }, error: "Invalid Web Push salt" },
    { name: "short auth secret", input: { auth: "AA" }, error: "Invalid Web Push auth secret" },
    {
      name: "short recipient key",
      input: { p256dh: "BA" },
      error: "Invalid Web Push recipient key",
    },
    {
      name: "mismatched sender keys",
      input: {
        localKey: { ...example.localKey, publicKey: Buffer.from(example.p256dh, "base64url") },
      },
      error: "Invalid Web Push sender key pair",
    },
  ])("rejects a $name", ({ input, error }) => {
    expect(() => encryptPush({ ...example, ...input })).toThrow(error);
  });
});
