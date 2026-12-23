// oxlint-disable effecttsgo/node-builtin-import -- The cases write transcript files and hash the spec's input independently.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";

import { TEST_FORMATS } from "../usageTestFormats.ts";
import { readTranscriptRecords } from "../usageTranscriptReader.ts";
import {
  providerAccountHash,
  readTranscriptFacts,
  withTranscriptFacts,
} from "./transcriptFacts.ts";

const ACCOUNT = "4a7d0c1e-account-uuid-raw";
const ORG_ONE = "9f00aa11-org-uuid-one";
const ORG_TWO = "9f00aa22-org-uuid-two";
// The rule names the input: first 16 hex of SHA-256 over "<account id>:<organization id or none>".
const specHash = (input: string) =>
  NodeCrypto.createHash("sha256").update(input).digest("hex").slice(0, 16);

const line = (value: unknown) => JSON.stringify(value);
const claudeOwner = (account: string, organization?: string) =>
  line({
    type: "session-owner",
    sessionId: "s-1",
    accountUuid: account,
    ...(organization === undefined ? {} : { organizationUuid: organization }),
    emailAddress: "person@example.com",
  });
const claudeAssistant = (
  requestId: string | undefined,
  fields: Record<string, unknown> = {},
  timestamp = "2026-12-01T10:00:00.000Z",
) =>
  line({
    type: "assistant",
    timestamp,
    ...(requestId === undefined ? {} : { requestId }),
    sessionId: "s-1",
    cwd: "/home/u/rucode",
    message: {
      id: `msg-${requestId ?? "none"}`,
      model: "claude-sonnet-4-5",
      usage: { input_tokens: 10, output_tokens: 5 },
    },
    ...fields,
  });

describe("readTranscriptFacts", () => {
  const cases: ReadonlyArray<{
    readonly name: string;
    readonly provider: "claude" | "codex" | "grok";
    readonly line: string;
    readonly expected: ReturnType<typeof readTranscriptFacts>;
  }> = [
    {
      name: "Claude session-owner hashes account and organization together",
      provider: "claude",
      line: claudeOwner(ACCOUNT, ORG_ONE),
      expected: { providerAccountHash: specHash(`${ACCOUNT}:${ORG_ONE}`) },
    },
    {
      name: "Claude session-owner without an organization hashes with none",
      provider: "claude",
      line: claudeOwner(ACCOUNT),
      expected: { providerAccountHash: specHash(`${ACCOUNT}:none`) },
    },
    {
      name: "Claude compaction boundary",
      provider: "claude",
      line: line({ type: "system", subtype: "compact_boundary", cwd: "/w" }),
      expected: { compaction: true, cwd: "/w" },
    },
    {
      name: "Claude assistant line names its request, folder and sidechain",
      provider: "claude",
      line: claudeAssistant("req-1", { isSidechain: true }),
      expected: { cwd: "/home/u/rucode", sidechain: true, requestId: "req-1" },
    },
    {
      name: "Claude system line of another subtype is not a compaction",
      provider: "claude",
      line: line({ type: "system", subtype: "informational" }),
      expected: null,
    },
    {
      name: "Codex session_meta hashes the creator with no organization",
      provider: "codex",
      line: line({
        type: "session_meta",
        payload: { id: "cx-1", creator_account_id: ACCOUNT, cwd: "/home/u/homebase" },
      }),
      expected: {
        sessionMeta: true,
        providerAccountHash: specHash(`${ACCOUNT}:none`),
        cwd: "/home/u/homebase",
      },
    },
    {
      name: "Codex turn_context names the turn and folder",
      provider: "codex",
      line: line({ type: "turn_context", payload: { turn_id: "t-9", cwd: "/w", model: "m" } }),
      expected: { turnId: "t-9", cwd: "/w" },
    },
    {
      name: "Codex compacted record",
      provider: "codex",
      line: line({ type: "compacted", payload: { message: "summary" } }),
      expected: { compaction: true },
    },
    {
      name: "a provider without facts",
      provider: "grok",
      line: claudeOwner(ACCOUNT, ORG_ONE),
      expected: null,
    },
    { name: "a line that is not JSON", provider: "claude", line: "{not json", expected: null },
  ];
  it.each(cases)("$name", (testCase) => {
    assert.deepStrictEqual(
      readTranscriptFacts(testCase.provider, testCase.line),
      testCase.expected,
    );
  });

  it("one login in two organizations is two hashes", () => {
    const one = readTranscriptFacts("claude", claudeOwner(ACCOUNT, ORG_ONE));
    const two = readTranscriptFacts("claude", claudeOwner(ACCOUNT, ORG_TWO));
    assert.notStrictEqual(one?.providerAccountHash, two?.providerAccountHash);
    assert.strictEqual(providerAccountHash(ACCOUNT, ORG_TWO), specHash(`${ACCOUNT}:${ORG_TWO}`));
  });

  it("never returns the raw account id, organization id or email", () => {
    const text = JSON.stringify(readTranscriptFacts("claude", claudeOwner(ACCOUNT, ORG_ONE)));
    for (const secret of [ACCOUNT, ORG_ONE, "person@example.com"]) {
      assert.notInclude(text, secret);
    }
  });
});

describe("withTranscriptFacts", () => {
  const writeTemp = async (name: string, contents: string) => {
    const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "transcript-facts-"));
    const file = NodePath.join(dir, name);
    await NodeFSP.writeFile(file, contents);
    return file;
  };

  it("attaches each record's facts and keeps the owner across a resumed read", async () => {
    const wrapped = withTranscriptFacts("claude", TEST_FORMATS.claude);
    const file = await writeTemp(
      "s-1.jsonl",
      `${claudeAssistant("req-0")}\n${claudeOwner(ACCOUNT, ORG_ONE)}\n${claudeAssistant("req-1")}\n${line({ type: "system", subtype: "compact_boundary" })}\n`,
    );
    const first = await readTranscriptRecords(file, wrapped.format);
    assert.isNotNull(first);
    const hash = specHash(`${ACCOUNT}:${ORG_ONE}`);
    assert.deepStrictEqual(
      first!.records.map((record) => wrapped.factsOf(record)),
      [
        {
          requestId: "req-0",
          providerAccountHash: null,
          cwd: "/home/u/rucode",
          sidechain: false,
          turnId: null,
        },
        {
          requestId: "req-1",
          providerAccountHash: hash,
          cwd: "/home/u/rucode",
          sidechain: false,
          turnId: null,
        },
      ],
    );
    assert.strictEqual(wrapped.decodeFacts(first!.position.state)?.compactions, 1);

    await NodeFSP.appendFile(
      file,
      `${claudeAssistant("req-2", { isSidechain: true, cwd: "/home/u/other" }, "2026-12-01T10:05:00.000Z")}\n`,
    );
    const resumed = await readTranscriptRecords(file, wrapped.format, first!.position);
    assert.isTrue(resumed!.resumed);
    assert.deepStrictEqual(
      resumed!.records.map((record) => wrapped.factsOf(record)),
      [
        {
          requestId: "req-2",
          providerAccountHash: hash,
          cwd: "/home/u/other",
          sidechain: true,
          turnId: null,
        },
      ],
    );
    assert.strictEqual(wrapped.decodeFacts(resumed!.position.state)?.compactions, 1);
  });

  it("reads the same facts from lines over the streaming threshold", async () => {
    const wrapped = withTranscriptFacts("claude", TEST_FORMATS.claude);
    const file = await writeTemp(
      "s-1.jsonl",
      `${claudeOwner(ACCOUNT, ORG_ONE)}\n${claudeAssistant("req-1", { isSidechain: true, padding: "x".repeat(4096) })}\n`,
    );
    const parsed = await readTranscriptRecords(file, wrapped.format, undefined, {
      streamingThresholdBytes: 64,
    });
    assert.deepStrictEqual(
      parsed!.records.map((record) => wrapped.factsOf(record)),
      [
        {
          requestId: "req-1",
          providerAccountHash: specHash(`${ACCOUNT}:${ORG_ONE}`),
          cwd: "/home/u/rucode",
          sidechain: true,
          turnId: null,
        },
      ],
    );
  });

  it("takes a Codex rollout's account and folder from its first session_meta only", async () => {
    const wrapped = withTranscriptFacts("codex", TEST_FORMATS.codex);
    const meta = (creator: string, cwd: string, id: string) =>
      line({
        type: "session_meta",
        timestamp: "2026-12-01T09:00:00.000Z",
        payload: { id, creator_account_id: creator, cwd },
      });
    const file = await writeTemp(
      "rollout.jsonl",
      [
        meta(ACCOUNT, "/home/u/child", "cx-child"),
        meta("ancestor-account", "/home/u/parent", "cx-parent"),
        line({
          type: "turn_context",
          timestamp: "2026-12-01T10:00:00.000Z",
          payload: { turn_id: "t-1", model: "gpt-5.5" },
        }),
        line({
          type: "token_usage_record",
          timestamp: "2026-12-01T10:00:01.000Z",
          payload: {
            response_id: "resp-1",
            usage: { input_tokens: 100, cached_input_tokens: 40, output_tokens: 7 },
          },
        }),
        "",
      ].join("\n"),
    );
    const parsed = await readTranscriptRecords(file, wrapped.format);
    assert.strictEqual(parsed!.records.length, 1);
    assert.strictEqual(parsed!.records[0]!.sessionId, "cx-child");
    assert.deepStrictEqual(wrapped.factsOf(parsed!.records[0]!), {
      requestId: null,
      providerAccountHash: specHash(`${ACCOUNT}:none`),
      cwd: "/home/u/child",
      sidechain: false,
      turnId: "t-1",
    });
  });
});
