import { describe, expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import {
  DispatchInstructionGiveInput,
  DispatchInstructionGiveResult,
  DispatchInstructionList,
  DispatchInstructionPreviewInput,
  DispatchInstructionSubscribeInput,
} from "./dispatchPair.ts";

const preview = {
  slug: "notes-ux",
  threadId: "thread:driver.1",
  kind: "hold",
  text: "Keep  this text.\n",
};
const give = {
  ...preview,
  requestId: "rq-1",
  confirm: "instruction give notes-ux with  dp's digest",
};

const decodeGiveResult = Schema.decodeUnknownSync(DispatchInstructionGiveResult);
const decodeList = Schema.decodeUnknownSync(DispatchInstructionList);

describe("DispatchInstruction inputs", () => {
  const decodePreview = Schema.decodeUnknownSync(DispatchInstructionPreviewInput);
  const decodeGive = Schema.decodeUnknownSync(DispatchInstructionGiveInput);
  const decodeSubscribe = Schema.decodeUnknownSync(DispatchInstructionSubscribeInput);

  it.each(["0", `a${"-".repeat(62)}9`])("accepts a boundary slug %s", (slug) => {
    expect(decodePreview({ ...preview, slug })).toEqual({ ...preview, slug });
    expect(decodeGive({ ...give, slug })).toEqual({ ...give, slug });
    expect(decodeSubscribe({ slug, threadId: null })).toEqual({ slug, threadId: null });
  });

  it.each(["", "a".repeat(65), "-run", "Upper", "run/child", "run ", undefined, 1])(
    "refuses a slug outside the contract %j",
    (slug) => {
      expect(() => decodePreview({ ...preview, slug })).toThrow();
      expect(() => decodeGive({ ...give, slug })).toThrow();
      expect(() => decodeSubscribe({ slug, threadId: null })).toThrow();
    },
  );

  it.each(["Z", "A0:._-" + "x".repeat(194)])("accepts a boundary request id %s", (requestId) => {
    expect(decodeGive({ ...give, requestId })).toEqual({ ...give, requestId });
  });

  it.each(["", "a".repeat(201), "-rq", "rq 1", "rq/1", " rq-1", undefined, -1])(
    "refuses a request id outside the contract %j",
    (requestId) => {
      expect(() => decodeGive({ ...give, requestId })).toThrow();
    },
  );

  it.each([
    ["empty", ""],
    ["4096 ASCII bytes", "a".repeat(4096)],
    ["4096 UTF-8 bytes", "é".repeat(2048)],
  ])("accepts %s of text unchanged", (_, text) => {
    expect(decodePreview({ ...preview, text })).toEqual({ ...preview, text });
    expect(decodeGive({ ...give, text })).toEqual({ ...give, text });
  });

  it.each([
    ["4097 ASCII bytes", "a".repeat(4097)],
    ["4097 UTF-8 bytes", "é".repeat(2048) + "a"],
    ["missing text", undefined],
    ["non-string text", -1],
  ])("refuses %s", (_, text) => {
    expect(() => decodePreview({ ...preview, text })).toThrow();
    expect(() => decodeGive({ ...give, text })).toThrow();
  });

  it.each(["stop", "hold", "resume", "note"])("accepts the %s instruction kind", (kind) => {
    const text = " Keep  this text.\n";
    expect(decodePreview({ ...preview, kind, text })).toEqual({ ...preview, kind, text });
  });

  it.each(["", "pause", undefined])("refuses an invalid kind %j", (kind) => {
    expect(() => decodePreview({ ...preview, kind })).toThrow();
  });

  it("accepts an addressed subscription", () => {
    const input = { slug: "notes-ux", threadId: "thread:driver.1" };
    expect(decodeSubscribe(input)).toEqual(input);
  });

  it.each(["", " ", undefined, 1])("refuses an invalid thread id %j", (threadId) => {
    expect(() => decodePreview({ ...preview, threadId })).toThrow();
    expect(() => decodeSubscribe({ slug: "notes-ux", threadId })).toThrow();
  });

  it.each(["", " \t", undefined, 1])("refuses an invalid confirmation %j", (confirm) => {
    expect(() => decodeGive({ ...give, confirm })).toThrow();
  });
});

describe("DispatchInstruction results", () => {
  const instruction = {
    id: "ins-0123456789ab",
    run: "notes-ux",
    threadId: "thread:driver.1",
    kind: "hold",
    text: "",
    digest: "sha256:4ca0",
    account: "operator.local",
    machine: "host-1",
    requestId: "rq-1",
    operator: "rucode",
    confirm: "instruction give notes-ux with dp's digest",
    pair: "none",
    givenAt: "2026-12-12T21:00:00Z",
  };

  it.each(["started", "queued", "steered", "restarted", "failed"])(
    "round-trips the %s delivery result",
    (delivery) => {
      const result = {
        instruction,
        duplicate: false,
        delivery,
        deliveryMessage: delivery === "failed" ? "Thread missing." : null,
      };
      expect(decodeGiveResult(result)).toEqual(result);
    },
  );

  it("round-trips the instruction and its acknowledgement", () => {
    const list = {
      slug: "notes-ux",
      entries: [
        {
          instruction,
          state: "declined",
          ack: {
            id: "ins-0123456789ab",
            outcome: "declined",
            note: "Already stopped.",
            threadId: "thread:driver.1",
            session: "session-1",
            account: "driver.local",
            ackedAt: "2026-12-12T21:01:00Z",
          },
          verified: false,
          problem: "account_mismatch",
        },
      ],
    };
    expect(decodeList(list)).toEqual(list);
  });
});
