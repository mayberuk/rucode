import * as Schema from "effect/Schema";

// Never onExcessProperty "error": dp adds optional fields under "dp-run/1", so an unnamed key
// is dropped from the row instead of failing the decode.
const feedRow = <const Event extends string, Fields extends Schema.Struct.Fields>(
  event: Event,
  fields: Fields,
) =>
  Schema.Struct({
    schema: Schema.Literal("dp-run/1"),
    ts: Schema.String,
    seq: Schema.optionalKey(Schema.Int),
    event: Schema.Literal(event),
    ...fields,
  });

const optionalString = Schema.optionalKey(Schema.String);
const optionalBoolean = Schema.optionalKey(Schema.Boolean);

const launch = {
  run: Schema.String,
  dir: Schema.String,
  part: Schema.String,
  wave: Schema.Number,
  pid: Schema.Number,
};

const decision = {
  id: Schema.String,
  dir: Schema.String,
  kind: Schema.String,
  part: Schema.String,
  wave: Schema.Number,
};

export const RunFeedRow = Schema.Union([
  feedRow("run-opened", {
    ...launch,
    spec: Schema.String,
    phases: Schema.Number,
    initiative: optionalString,
    request: optionalString,
    previous_pid: Schema.optionalKey(Schema.Number),
    previous_end: optionalString,
  }),
  feedRow("phase-settled", {
    ...launch,
    phase: Schema.String,
    passed: Schema.Boolean,
    disposition: Schema.String,
    failed: optionalString,
  }),
  feedRow("run-settled", {
    ...launch,
    outcome: Schema.String,
    reason: optionalString,
    request: optionalString,
  }),
  feedRow("gate-opened", {
    ...launch,
    initiative: optionalString,
  }),
  feedRow("gate-settled", {
    ...launch,
    outcome: Schema.String,
    record: Schema.String,
    revision: Schema.String,
    reused: optionalBoolean,
    attempts: optionalString,
    failed: optionalString,
    initiative: optionalString,
    ledger: optionalBoolean,
  }),
  feedRow("heartbeat", {
    ...launch,
    role: Schema.Literals(["wave-run", "gate"]),
    every_s: Schema.Number,
  }),
  feedRow("decision-raised", {
    ...decision,
    default: optionalString,
    apply_after: optionalString,
    needs_person: optionalBoolean,
    initiative: optionalString,
    obligation: optionalString,
    phase: optionalString,
    protection: optionalString,
    person_only: optionalString,
    file: optionalString,
  }),
  feedRow("decision-resolved", {
    ...decision,
    state: Schema.String,
    chosen_by: Schema.String,
    choice: optionalString,
    phase: optionalString,
    protection: optionalString,
    grant: optionalString,
    chosen_via: optionalString,
    quote: optionalString,
  }),
  feedRow("decision-applied", {
    ...decision,
    choice: Schema.String,
    reason: Schema.String,
  }),
  feedRow("part-merged", {
    initiative: Schema.String,
    part: Schema.String,
    commit: Schema.String,
    note: optionalString,
  }),
]);
export type RunFeedRow = typeof RunFeedRow.Type;
