import { resolveCommandPath } from "@t3tools/shared/shell";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SchemaIssue from "effect/SchemaIssue";

import * as ProcessRunner from "../../processRunner.ts";

// dp is Go, so an empty list arrives as null.
const nullableStrings = Schema.NullOr(Schema.Array(Schema.String));
const optionalText = Schema.optionalKey(Schema.NullOr(Schema.String));

const Stages = Schema.Array(
  Schema.Struct({
    number: Schema.Number,
    state: Schema.String,
    branches: nullableStrings,
    plans: Schema.Struct({ written: Schema.Number, total: Schema.Number }),
    draftingDue: Schema.optionalKey(Schema.Boolean),
    needsPerson: Schema.Boolean,
    approval: Schema.optionalKey(
      Schema.NullOr(
        Schema.Struct({
          actor: Schema.String,
          at: optionalText,
          summary: optionalText,
          stale: Schema.optionalKey(Schema.Boolean),
        }),
      ),
    ),
  }),
);

const Backlog = Schema.Array(
  Schema.Struct({
    part: Schema.String,
    stage: Schema.Number,
    outcome: optionalText,
    interfaces: Schema.optionalKey(nullableStrings),
    dependsOn: Schema.optionalKey(nullableStrings),
  }),
);

const InitiativeShow = Schema.Struct({
  initiative: Schema.Struct({ slug: Schema.String, title: Schema.String, repos: nullableStrings }),
  parts: Schema.NullOr(
    Schema.Array(
      Schema.Struct({
        id: Schema.String,
        title: Schema.String,
        repo: Schema.String,
        zone: nullableStrings,
        dependsOn: Schema.optionalKey(nullableStrings),
        wave: Schema.Number,
        status: Schema.String,
      }),
    ),
  ),
  waves: Schema.NullOr(
    Schema.Array(
      Schema.Struct({
        number: Schema.Number,
        opened: Schema.Boolean,
        closed: Schema.Boolean,
        parts: nullableStrings,
      }),
    ),
  ),
  progress: Schema.optionalKey(
    Schema.NullOr(
      Schema.Array(
        Schema.Struct({
          part: Schema.String,
          lastEventAt: optionalText,
          notes: Schema.optionalKey(Schema.NullOr(Schema.Array(Schema.Unknown))),
          gate: Schema.optionalKey(
            Schema.NullOr(
              Schema.Struct({ passed: Schema.Boolean, at: optionalText, record: optionalText }),
            ),
          ),
        }),
      ),
    ),
  ),
  deliveries: Schema.optionalKey(
    Schema.NullOr(Schema.Array(Schema.Struct({ part_id: Schema.String, mr: Schema.String }))),
  ),
  // Decoded on their own, so that a bad one does not discard the rest of the state.
  stages: Schema.optionalKey(Schema.Unknown),
  backlog: Schema.optionalKey(Schema.Unknown),
  closed: Schema.Boolean,
});

const decodeInitiativeShow = Schema.decodeUnknownResult(Schema.fromJsonString(InitiativeShow));
const decodeStages = Schema.decodeUnknownResult(Stages);
const decodeBacklog = Schema.decodeUnknownResult(Backlog);

// Paths only: the formatted messages can quote the rejected input.
const failingPaths = (error: Schema.SchemaError, ...root: ReadonlyArray<string>) =>
  SchemaIssue.makeFormatterStandardSchemaV1()(error.issue).issues.map(({ path }) =>
    [...root, ...(path ?? [])].join("."),
  );

const decodeShowField = Effect.fnUntraced(function* <A>(
  slug: string,
  field: string,
  decode: (value: unknown) => Result.Result<A, Schema.SchemaError>,
  value: unknown,
) {
  if (value === undefined || value === null) return null;
  const decoded = decode(value);
  if (Result.isSuccess(decoded)) return decoded.success;
  yield* Effect.logWarning("dp initiative show returned an unreadable field", {
    slug,
    paths: failingPaths(decoded.failure, field),
  });
  return null;
});

export interface DispatchInitiativeStage {
  readonly number: number;
  readonly state: string;
  readonly branches: ReadonlyArray<string>;
  readonly plans: { readonly written: number; readonly total: number };
  readonly needsPerson: boolean;
  readonly approval: {
    readonly actor: "person" | "coordinator";
    readonly at: string | null;
    readonly summary: string | null;
  } | null;
  /** A later split outgrew the approval, which `approval` then leaves out. */
  readonly approvalOutOfDate?: boolean;
}

export interface DispatchBacklogEntry {
  readonly part: string;
  readonly stage: number;
  readonly outcome: string | null;
  readonly interfaces: ReadonlyArray<string>;
  readonly dependsOn: ReadonlyArray<string>;
}

export interface DispatchInitiativeState {
  readonly initiative: {
    readonly slug: string;
    readonly title: string;
    readonly repos: ReadonlyArray<string>;
  };
  readonly parts: ReadonlyArray<{
    readonly id: string;
    readonly title: string;
    readonly repo: string;
    readonly zone: ReadonlyArray<string>;
    readonly dependsOn?: ReadonlyArray<string>;
    readonly wave: number;
    readonly status: string;
  }>;
  readonly waves: ReadonlyArray<{
    readonly number: number;
    readonly opened: boolean;
    readonly closed: boolean;
    readonly parts: ReadonlyArray<string>;
  }>;
  readonly progress: ReadonlyArray<{
    readonly part: string;
    readonly lastEventAt: string | null;
    readonly noted?: boolean;
    readonly gate: {
      readonly passed: boolean;
      readonly at: string | null;
      readonly record: string | null;
    } | null;
  }>;
  readonly deliveries: ReadonlyArray<{ readonly part: string; readonly mr: string }>;
  readonly stages?: ReadonlyArray<DispatchInitiativeStage> | null;
  /** dp reported stages that could not be decoded, so `stages` is null without meaning none. */
  readonly stagesUnreadable?: boolean;
  readonly backlog?: ReadonlyArray<DispatchBacklogEntry>;
  readonly closed: boolean;
}

/** Runs `dp initiative show`, never `dp status show`, which rewrites the live registry entry. */
export const readInitiativeState = Effect.fn("DispatchReader.readInitiativeState")(function* (
  slug: string,
) {
  const runner = yield* ProcessRunner.ProcessRunner;
  const dp = yield* resolveCommandPath("dp");
  if (dp === null) return null;
  const output = yield* runner
    .run({
      command: dp,
      args: ["initiative", "show", slug, "--json"],
      timeout: Duration.seconds(15),
    })
    .pipe(Effect.option);
  if (Option.isNone(output) || output.value.code !== 0) return null;
  const decoded = decodeInitiativeShow(output.value.stdout);
  if (Result.isFailure(decoded)) {
    yield* Effect.logWarning("dp initiative show returned unreadable JSON", {
      slug,
      paths: failingPaths(decoded.failure),
    });
    return null;
  }
  const state = decoded.success;
  const stages = yield* decodeShowField(slug, "stages", decodeStages, state.stages);
  const backlog = yield* decodeShowField(slug, "backlog", decodeBacklog, state.backlog);
  return {
    initiative: { ...state.initiative, repos: state.initiative.repos ?? [] },
    parts: (state.parts ?? []).map((part) => ({
      ...part,
      zone: part.zone ?? [],
      dependsOn: part.dependsOn ?? [],
    })),
    waves: (state.waves ?? []).map((wave) => ({ ...wave, parts: wave.parts ?? [] })),
    progress: (state.progress ?? []).map(({ part, lastEventAt, notes, gate }) => ({
      part,
      lastEventAt: lastEventAt ?? null,
      ...(notes?.length && { noted: true }),
      gate: gate ? { passed: gate.passed, at: gate.at ?? null, record: gate.record ?? null } : null,
    })),
    deliveries: (state.deliveries ?? []).map(({ part_id, mr }) => ({ part: part_id, mr })),
    stages:
      stages?.map(({ number, state, branches, plans, needsPerson, approval }) => ({
        number,
        state,
        branches: branches ?? [],
        plans,
        needsPerson,
        approval:
          !approval?.stale && (approval?.actor === "person" || approval?.actor === "coordinator")
            ? {
                actor: approval.actor,
                at: approval.at ?? null,
                summary: approval.summary ?? null,
              }
            : null,
        ...(approval?.stale && { approvalOutOfDate: true }),
      })) ?? null,
    ...(stages === null && state.stages != null && { stagesUnreadable: true }),
    backlog: (backlog ?? []).map(({ part, stage, outcome, interfaces, dependsOn }) => ({
      part,
      stage,
      outcome: outcome ?? null,
      interfaces: interfaces ?? [],
      dependsOn: dependsOn ?? [],
    })),
    closed: state.closed,
  } satisfies DispatchInitiativeState as DispatchInitiativeState;
});
