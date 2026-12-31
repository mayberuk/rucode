// oxlint-disable effecttsgo/node-builtin-import -- A synchronous digest inside the per-line parser.
import * as NodeCrypto from "node:crypto";

import type { UsageProviderKind } from "@t3tools/contracts/usage";
import type {
  SelectedFields,
  TranscriptUsageFormat,
  UsageRecord,
} from "@t3tools/provider-core/server/usage";
import * as Schema from "effect/Schema";

/** What one transcript line says beyond its tokens. Raw account ids never leave this module. */
export interface TranscriptFact {
  readonly providerAccountHash?: string;
  readonly cwd?: string;
  readonly sidechain?: boolean;
  readonly compaction?: true;
  readonly requestId?: string;
  readonly turnId?: string;
  readonly sessionMeta?: true;
}

/** First 16 hex of SHA-256 over `<account id>:<organization id or none>`. */
export function providerAccountHash(accountId: string, organizationId: string | null): string {
  return NodeCrypto.createHash("sha256")
    .update(`${accountId}:${organizationId ?? "none"}`)
    .digest("hex")
    .slice(0, 16);
}

type JsonObject = Readonly<Record<string, unknown>>;

const objectOf = (value: unknown): JsonObject | null =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as JsonObject)
    : null;

const textOf = (value: unknown): string | undefined =>
  typeof value === "string" && value.length > 0 ? value : undefined;

function claudeFacts(record: JsonObject): TranscriptFact | null {
  const fact: { -readonly [K in keyof TranscriptFact]: TranscriptFact[K] } = {};
  if (record["type"] === "session-owner") {
    const owner = objectOf(record["owner"]) ?? record;
    const account = textOf(owner["accountUuid"]) ?? textOf(owner["account_uuid"]);
    const organization =
      textOf(owner["organizationUuid"]) ?? textOf(owner["organization_uuid"]) ?? null;
    if (account !== undefined)
      fact.providerAccountHash = providerAccountHash(account, organization);
  }
  if (record["type"] === "system" && record["subtype"] === "compact_boundary") {
    fact.compaction = true;
  }
  const cwd = textOf(record["cwd"]);
  if (cwd !== undefined) fact.cwd = cwd;
  if (typeof record["isSidechain"] === "boolean") fact.sidechain = record["isSidechain"];
  const requestId = textOf(record["requestId"]);
  if (requestId !== undefined) fact.requestId = requestId;
  return Object.keys(fact).length === 0 ? null : fact;
}

function codexFacts(record: JsonObject): TranscriptFact | null {
  const payload = objectOf(record["payload"]);
  const fact: { -readonly [K in keyof TranscriptFact]: TranscriptFact[K] } = {};
  if (record["type"] === "compacted") fact.compaction = true;
  if (payload === null) return fact.compaction ? fact : null;
  if (record["type"] === "session_meta") {
    fact.sessionMeta = true;
    const creator = textOf(payload["creator_account_id"]);
    if (creator !== undefined) fact.providerAccountHash = providerAccountHash(creator, null);
  }
  if (record["type"] === "turn_context") {
    const turnId = textOf(payload["turn_id"]);
    if (turnId !== undefined) fact.turnId = turnId;
  }
  if (record["type"] === "session_meta" || record["type"] === "turn_context") {
    const cwd = textOf(payload["cwd"]);
    if (cwd !== undefined) fact.cwd = cwd;
  }
  return Object.keys(fact).length === 0 ? null : fact;
}

function factsOf(provider: UsageProviderKind, parsed: unknown): TranscriptFact | null {
  const record = objectOf(parsed);
  if (record === null) return null;
  switch (provider) {
    case "claude":
      return claudeFacts(record);
    case "codex":
      return codexFacts(record);
    default:
      return null;
  }
}

export function readTranscriptFacts(
  provider: UsageProviderKind,
  line: string,
): TranscriptFact | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return null;
  }
  return factsOf(provider, parsed);
}

export function transcriptLineCwd(line: string): string | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return undefined;
  }
  const record = objectOf(parsed);
  if (record === null) return undefined;
  return claudeFacts(record)?.cwd ?? codexFacts(record)?.cwd;
}

/** The facts in force when a record's line was read. */
export interface RecordFacts {
  readonly requestId: string | null;
  readonly providerAccountHash: string | null;
  readonly cwd: string | null;
  readonly sidechain: boolean;
  readonly turnId: string | null;
}

const FactsState = Schema.Struct({
  providerAccountHash: Schema.mutableKey(Schema.NullOr(Schema.String)),
  cwd: Schema.mutableKey(Schema.NullOr(Schema.String)),
  turnId: Schema.mutableKey(Schema.NullOr(Schema.String)),
  compactions: Schema.mutableKey(Schema.Int),
  sawSessionMeta: Schema.mutableKey(Schema.Boolean),
});
export type FactsState = typeof FactsState.Type;

export interface FactsParseState {
  readonly inner: unknown;
  readonly facts: FactsState;
}

const initialFacts = (): FactsState => ({
  providerAccountHash: null,
  cwd: null,
  turnId: null,
  compactions: 0,
  sawSessionMeta: false,
});

const EXTRA_FIELDS: Partial<Record<UsageProviderKind, SelectedFields>> = {
  claude: {
    cwd: true,
    isSidechain: true,
    subtype: true,
    owner: true,
    accountUuid: true,
    account_uuid: true,
    organizationUuid: true,
    organization_uuid: true,
  },
  codex: { payload: { cwd: true, creator_account_id: true } },
};

// Owner and compaction lines carry no usage, so the gate would skip them without these.
const EXTRA_MARKERS: Partial<Record<UsageProviderKind, ReadonlyArray<string>>> = {
  claude: ['"session-owner"', '"compact_boundary"'],
  codex: ['"compacted"'],
};

function mergeFields(a: SelectedFields, b: SelectedFields): SelectedFields {
  const merged: Record<string, true | SelectedFields> = { ...a };
  for (const [key, value] of Object.entries(b)) {
    const existing = merged[key];
    merged[key] =
      existing === undefined || existing === true || value === true
        ? (existing ?? value)
        : mergeFields(existing, value);
  }
  return merged;
}

export interface FactsFormat {
  readonly format: TranscriptUsageFormat<FactsParseState>;
  /** Facts of a record this format produced; undefined for any other record. */
  readonly factsOf: (record: UsageRecord) => RecordFacts | undefined;
  readonly decodeFacts: (state: unknown) => FactsState | null;
}

/**
 * Wraps a Claude or Codex format so each line is parsed once and every record it yields keeps the
 * facts in force at its line. The facts ride in the parser state, so a resumed read keeps them.
 */
export function withTranscriptFacts(
  provider: "claude" | "codex",
  inner: TranscriptUsageFormat<unknown>,
): FactsFormat {
  const recordFacts = new WeakMap<UsageRecord, RecordFacts>();
  const innerSchema = inner.state?.schema ?? Schema.Null;
  const StateSchema = Schema.Struct({ inner: innerSchema, facts: FactsState });
  const decodeFactsOption = Schema.decodeUnknownOption(StateSchema);

  const parseObject = (parsed: unknown, state: FactsParseState): readonly UsageRecord[] => {
    const fact = factsOf(provider, parsed);
    const facts = state.facts;
    const ownsMeta = fact?.sessionMeta === true && !facts.sawSessionMeta;
    if (fact?.sessionMeta === true) facts.sawSessionMeta = true;
    // A forked Codex rollout repeats its ancestors' metas; only the first names this session.
    if (fact !== null && (fact.sessionMeta !== true || ownsMeta)) {
      if (fact.providerAccountHash !== undefined) {
        facts.providerAccountHash = fact.providerAccountHash;
      }
      if (fact.cwd !== undefined) facts.cwd = fact.cwd;
    }
    if (fact?.turnId !== undefined) facts.turnId = fact.turnId;
    if (fact?.compaction === true) facts.compactions += 1;
    const records = inner.parseProjected(parsed, state.inner);
    for (const record of records) {
      recordFacts.set(record, {
        requestId: fact?.requestId ?? null,
        providerAccountHash: facts.providerAccountHash,
        cwd: fact?.cwd ?? facts.cwd,
        sidechain: fact?.sidechain ?? false,
        turnId: facts.turnId,
      });
    }
    return records;
  };

  const format: TranscriptUsageFormat<FactsParseState> = {
    selectFields: mergeFields(inner.selectFields, EXTRA_FIELDS[provider] ?? {}),
    usageMarkers: [...inner.usageMarkers, ...(EXTRA_MARKERS[provider] ?? [])],
    parseLine: (line, state) => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        return [];
      }
      return parseObject(parsed, state);
    },
    parseProjected: parseObject,
    ...(inner.readMalformedRecords === undefined
      ? {}
      : {
          readMalformedRecords: (state: FactsParseState) =>
            inner.readMalformedRecords!(state.inner),
        }),
    state: {
      initial: () => ({ inner: inner.state?.initial() ?? null, facts: initialFacts() }),
      schema: StateSchema as unknown as Schema.Codec<FactsParseState, unknown>,
    },
  };

  return {
    format,
    factsOf: (record) => recordFacts.get(record),
    decodeFacts: (state) => {
      const decoded = decodeFactsOption(state);
      return decoded._tag === "Some" ? decoded.value.facts : null;
    },
  };
}
