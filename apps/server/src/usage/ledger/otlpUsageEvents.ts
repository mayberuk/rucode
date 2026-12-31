// oxlint-disable effecttsgo/node-builtin-import -- Effect's Digest is effectful; this mapper is synchronous.
import * as NodeCrypto from "node:crypto";

import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  UsageRecordSource,
  type UsageRecord,
  type UsageRecordSource as UsageRecordSourceType,
} from "@t3tools/contracts/usageLedger";
import * as DateTime from "effect/DateTime";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

const CLAUDE_API_REQUEST_EVENT = "claude_code.api_request";
const isUsageRecordSource = Schema.is(UsageRecordSource);

type Attributes = ReadonlyMap<string, unknown>;

const arrayAt = (value: unknown, key: string): ReadonlyArray<unknown> => {
  if (!Predicate.isObject(value)) return [];
  const entry = (value as Record<string, unknown>)[key];
  return Array.isArray(entry) ? entry : [];
};

const fieldAt = (value: unknown, key: string): unknown =>
  Predicate.isObject(value) ? (value as Record<string, unknown>)[key] : undefined;

// OTLP JSON wraps each value as `{ stringValue }`, `{ intValue }` (int64 written as a string), and so on.
const anyValue = (value: unknown): unknown => {
  if (!Predicate.isObject(value)) return undefined;
  const wrapped = value as Record<string, unknown>;
  return wrapped.stringValue ?? wrapped.intValue ?? wrapped.doubleValue ?? wrapped.boolValue;
};

const attributesOf = (owner: unknown): Attributes => {
  const attributes = new Map<string, unknown>();
  for (const entry of arrayAt(owner, "attributes")) {
    const key = fieldAt(entry, "key");
    if (typeof key === "string") attributes.set(key, anyValue(fieldAt(entry, "value")));
  }
  return attributes;
};

const stringAttribute = (attributes: Attributes, key: string): string | null => {
  const value = attributes.get(key);
  return typeof value === "string" && value.length > 0 ? value : null;
};

const numberAttribute = (attributes: Attributes, key: string): number | null => {
  const value = attributes.get(key);
  const parsed =
    typeof value === "number" ? value : typeof value === "string" ? Number(value) : Number.NaN;
  return Number.isFinite(parsed) ? parsed : null;
};

const tokenAttribute = (attributes: Attributes, key: string): number =>
  Math.max(0, Math.trunc(numberAttribute(attributes, key) ?? 0));

// Exporters put the event name in the record's `eventName`, an `event.name` attribute or the body.
const isClaudeApiRequest = (record: unknown, attributes: Attributes): boolean =>
  [
    fieldAt(record, "eventName"),
    attributes.get("event.name"),
    anyValue(fieldAt(record, "body")),
  ].includes(CLAUDE_API_REQUEST_EVENT);

const unixNanoToMillis = (value: unknown): number | null => {
  if (typeof value !== "string" && typeof value !== "number") return null;
  try {
    const millis = Number(BigInt(value) / 1_000_000n);
    return millis > 0 ? millis : null;
  } catch {
    return null;
  }
};

const recordTime = (record: unknown, now: DateTime.Utc): DateTime.Utc => {
  const millis =
    unixNanoToMillis(fieldAt(record, "timeUnixNano")) ??
    unixNanoToMillis(fieldAt(record, "observedTimeUnixNano"));
  return millis === null ? now : DateTime.makeUnsafe(millis);
};

/** First 16 hex of SHA-256 over `<account id>:<organization id or none>`; raw ids never leave here. */
const providerAccountHash = (accountId: string | null, organizationId: string | null) =>
  accountId === null
    ? null
    : NodeCrypto.createHash("sha256")
        .update(`${accountId}:${organizationId ?? "none"}`)
        .digest("hex")
        .slice(0, 16);

// Attribution rule order for a record with no thread, instance or transcript behind it.
const sourceOf = (initiative: string | null, declared: string | null): UsageRecordSourceType => {
  if (initiative !== null) return "dispatch";
  return declared !== null && isUsageRecordSource(declared) ? declared : "unknown";
};

/**
 * Maps OTLP/HTTP JSON logs to Claude request records. Codex events are dropped because the local
 * Codex OTel probe has not passed. `accountKey` is left null for the alias table to fill.
 */
export function usageRecordsFromOtlpLogs(
  body: unknown,
  context: { readonly environmentId: EnvironmentId; readonly now: DateTime.Utc },
): ReadonlyArray<UsageRecord> {
  const records: Array<UsageRecord> = [];
  for (const resourceLog of arrayAt(body, "resourceLogs")) {
    const resource = attributesOf(fieldAt(resourceLog, "resource"));
    const initiative = stringAttribute(resource, "t3.initiative");
    const source = sourceOf(initiative, stringAttribute(resource, "t3.source"));
    for (const scopeLog of arrayAt(resourceLog, "scopeLogs")) {
      for (const logRecord of arrayAt(scopeLog, "logRecords")) {
        const attributes = attributesOf(logRecord);
        if (!isClaudeApiRequest(logRecord, attributes)) continue;
        const requestId = stringAttribute(attributes, "request_id");
        const model = stringAttribute(attributes, "model");
        if (requestId === null || model === null) continue;
        const costUsd = numberAttribute(attributes, "cost_usd");
        const reportedCost = costUsd !== null && costUsd >= 0 ? costUsd : null;
        records.push({
          provider: "claude",
          requestId,
          at: recordTime(logRecord, context.now),
          model,
          sessionId: stringAttribute(attributes, "session.id"),
          accountKey: null,
          providerAccountHash: providerAccountHash(
            stringAttribute(attributes, "user.account_uuid"),
            stringAttribute(attributes, "organization.id"),
          ),
          providerInstanceId: null,
          environmentId: context.environmentId,
          origin: "otel",
          source,
          projectId: null,
          threadId: null,
          initiative,
          folder: null,
          tokens: {
            input: tokenAttribute(attributes, "input_tokens"),
            cacheWrite5m: tokenAttribute(attributes, "cache_creation_5m_tokens"),
            cacheWrite1h: tokenAttribute(attributes, "cache_creation_1h_tokens"),
            cacheRead: tokenAttribute(attributes, "cache_read_tokens"),
            output: tokenAttribute(attributes, "output_tokens"),
            reasoning: 0,
          },
          costUsd: reportedCost ?? 0,
          costSource: reportedCost === null ? "unpriced" : "providerReported",
        });
      }
    }
  }
  return records;
}
