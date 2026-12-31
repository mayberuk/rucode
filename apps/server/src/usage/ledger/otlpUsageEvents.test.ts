import { assert, describe, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { UsageRecord } from "@t3tools/contracts/usageLedger";
import * as DateTime from "effect/DateTime";

import { usageRecordsFromOtlpLogs } from "./otlpUsageEvents.ts";

const environmentId = EnvironmentId.make("env-devbox");
const NOW_MS = Date.parse("2026-12-21T12:00:00.000Z");
const AT_MS = Date.parse("2026-12-21T10:30:00.000Z");
const now = DateTime.makeUnsafe(NOW_MS);
const nanos = (ms: number) => (BigInt(ms) * 1_000_000n).toString();

// printf '%s' 'acct-uuid-1:org-1' | sha256sum, first 16 hex.
const HASH_WITH_ORG = "2313e166c31de932";
// printf '%s' 'acct-uuid-1:none' | sha256sum, first 16 hex.
const HASH_WITHOUT_ORG = "217d756292bd3cfd";

type Value =
  | { readonly stringValue: string }
  | { readonly intValue: string | number }
  | { readonly doubleValue: number };
const attrs = (values: Record<string, Value>) =>
  Object.entries(values).map(([key, value]) => ({ key, value }));
const str = (stringValue: string) => ({ stringValue });
const int = (intValue: string | number) => ({ intValue });
const dbl = (doubleValue: number) => ({ doubleValue });

const apiRequestAttributes: Record<string, Value> = {
  "event.name": str("claude_code.api_request"),
  request_id: str("req_011"),
  model: str("claude-opus-4-5"),
  input_tokens: int("12"),
  output_tokens: int(340),
  cache_read_tokens: int("5600"),
  cache_creation_5m_tokens: int("70"),
  cache_creation_1h_tokens: int("800"),
  cost_usd: dbl(0.125),
  "session.id": str("session-a"),
  "user.account_uuid": str("acct-uuid-1"),
  "organization.id": str("org-1"),
};

const logRecord = (
  attributes: Record<string, Value>,
  extra: Record<string, unknown> = { timeUnixNano: nanos(AT_MS) },
) => ({ ...extra, attributes: attrs(attributes) });

const body = (
  logRecords: ReadonlyArray<unknown>,
  resource: Record<string, Value> = {},
  scopeName = "com.anthropic.claude_code.events",
) => ({
  resourceLogs: [
    {
      resource: { attributes: attrs(resource) },
      scopeLogs: [{ scope: { name: scopeName }, logRecords }],
    },
  ],
});

const map = (input: unknown) => usageRecordsFromOtlpLogs(input, { environmentId, now });

const expected = (fields: Partial<UsageRecord> = {}): UsageRecord => ({
  provider: "claude",
  requestId: "req_011",
  at: DateTime.makeUnsafe(AT_MS),
  model: "claude-opus-4-5",
  sessionId: "session-a",
  accountKey: null,
  providerAccountHash: HASH_WITH_ORG,
  providerInstanceId: null,
  environmentId,
  origin: "otel",
  source: "unknown",
  projectId: null,
  threadId: null,
  initiative: null,
  folder: null,
  tokens: {
    input: 12,
    cacheWrite5m: 70,
    cacheWrite1h: 800,
    cacheRead: 5600,
    output: 340,
    reasoning: 0,
  },
  costUsd: 0.125,
  costSource: "providerReported",
  ...fields,
});

const without = (key: string) =>
  Object.fromEntries(Object.entries(apiRequestAttributes).filter(([name]) => name !== key));

describe("usageRecordsFromOtlpLogs", () => {
  it("maps a claude_code.api_request event to one request record", () => {
    assert.deepStrictEqual(map(body([logRecord(apiRequestAttributes)])), [expected()]);
  });

  it.each([
    {
      name: "the record's eventName field",
      record: logRecord(without("event.name"), {
        timeUnixNano: nanos(AT_MS),
        eventName: "claude_code.api_request",
      }),
    },
    {
      name: "the log body",
      record: logRecord(without("event.name"), {
        timeUnixNano: nanos(AT_MS),
        body: { stringValue: "claude_code.api_request" },
      }),
    },
  ])("recognises the event name from $name", ({ record }) => {
    assert.deepStrictEqual(map(body([record])), [expected()]);
  });

  it.each([
    { name: "a user prompt", eventName: "claude_code.user_prompt" },
    { name: "a tool result", eventName: "claude_code.tool_result" },
    { name: "an API error", eventName: "claude_code.api_error" },
    { name: "a Codex response", eventName: "codex.sse_event" },
    { name: "a bare api_request name", eventName: "api_request" },
  ])("drops $name even when it carries request attributes", ({ eventName }) => {
    const record = logRecord({ ...apiRequestAttributes, "event.name": str(eventName) });
    assert.deepStrictEqual(map(body([record], {}, "codex_otel")), []);
  });

  it("keeps only the api_request record out of a mixed batch", () => {
    const prompt = logRecord({
      "event.name": str("claude_code.user_prompt"),
      prompt: str("summarise the secret plan"),
      "session.id": str("session-a"),
    });
    assert.deepStrictEqual(map(body([prompt, logRecord(apiRequestAttributes)])), [expected()]);
  });

  it.each([
    {
      name: "an organization",
      account: { "organization.id": str("org-1") },
      hash: HASH_WITH_ORG,
    },
    { name: "no organization", account: {}, hash: HASH_WITHOUT_ORG },
  ])("hashes the account with $name and drops the raw ids", ({ account, hash }) => {
    const attributes = {
      ...without("organization.id"),
      ...account,
    };
    const [record] = map(body([logRecord(attributes)]));
    assert.strictEqual(record?.providerAccountHash, hash);
    const serialized = JSON.stringify(record);
    assert.notInclude(serialized, "acct-uuid-1");
    assert.notInclude(serialized, "org-1");
  });

  it("leaves the hash null without an account id", () => {
    assert.deepStrictEqual(map(body([logRecord(without("user.account_uuid"))])), [
      expected({ providerAccountHash: null }),
    ]);
  });

  it("marks a request without cost_usd as unpriced at zero", () => {
    assert.deepStrictEqual(map(body([logRecord(without("cost_usd"))])), [
      expected({ costUsd: 0, costSource: "unpriced" }),
    ]);
  });

  it("does not treat a negative cost as provider reported", () => {
    const record = logRecord({ ...apiRequestAttributes, cost_usd: dbl(-1) });
    assert.deepStrictEqual(map(body([record])), [expected({ costUsd: 0, costSource: "unpriced" })]);
  });

  it.each([
    {
      name: "an initiative makes it a dispatch run",
      resource: { "t3.initiative": str("account-fleet"), "t3.source": str("coordinator") },
      fields: { initiative: "account-fleet", source: "dispatch" },
    },
    {
      name: "a known t3.source is used without an initiative",
      resource: { "t3.source": str("terminal") },
      fields: { initiative: null, source: "terminal" },
    },
    {
      name: "an unknown t3.source falls back to unknown",
      resource: { "t3.source": str("cron") },
      fields: { initiative: null, source: "unknown" },
    },
    {
      name: "no resource attributes leave it unknown",
      resource: {},
      fields: { initiative: null, source: "unknown" },
    },
  ] as const)("attributes the source when $name", ({ resource, fields }) => {
    assert.deepStrictEqual(map(body([logRecord(apiRequestAttributes)], resource)), [
      expected(fields),
    ]);
  });

  it.each([
    { name: "request_id", key: "request_id" },
    { name: "model", key: "model" },
  ])("drops a record without $name", ({ key }) => {
    assert.deepStrictEqual(map(body([logRecord(without(key))])), []);
  });

  it.each([
    {
      name: "timeUnixNano",
      extra: { timeUnixNano: nanos(AT_MS), observedTimeUnixNano: nanos(AT_MS + 5_000) },
      at: AT_MS,
    },
    {
      name: "observedTimeUnixNano when timeUnixNano is zero",
      extra: { timeUnixNano: "0", observedTimeUnixNano: nanos(AT_MS + 5_000) },
      at: AT_MS + 5_000,
    },
    { name: "the receive time when neither is set", extra: {}, at: NOW_MS },
  ])("dates the record from $name", ({ extra, at }) => {
    assert.deepStrictEqual(map(body([logRecord(apiRequestAttributes, extra)])), [
      expected({ at: DateTime.makeUnsafe(at) }),
    ]);
  });

  it("reads token counts sent as strings, numbers or doubles and floors bad ones at zero", () => {
    const record = logRecord({
      ...apiRequestAttributes,
      input_tokens: dbl(12),
      output_tokens: str("340"),
      cache_read_tokens: int(-4),
      cache_creation_5m_tokens: str("lots"),
    });
    assert.deepStrictEqual(map(body([record])), [
      expected({
        tokens: {
          input: 12,
          cacheWrite5m: 0,
          cacheWrite1h: 800,
          cacheRead: 0,
          output: 340,
          reasoning: 0,
        },
      }),
    ]);
  });

  it.each([
    { name: "null", input: null },
    { name: "a string", input: "resourceLogs" },
    { name: "a non-array resourceLogs", input: { resourceLogs: "x" } },
    { name: "a resource log without scopeLogs", input: { resourceLogs: [{}] } },
  ])("returns nothing for $name", ({ input }) => {
    assert.deepStrictEqual(map(input), []);
  });
});
