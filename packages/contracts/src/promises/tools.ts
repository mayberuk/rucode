import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { NonNegativeInt, PositiveInt, isNonBlank } from "../baseSchemas.ts";
import {
  Decision,
  LoginReading,
  PersonMessage,
  PieceRef,
  PieceWaits,
  PromiseEntry,
  PromiseLink,
} from "./entities.ts";

export const ChiefWorkReadingResult = LoginReading;
export type ChiefWorkReadingResult = typeof ChiefWorkReadingResult.Type;

export const ChiefListParameters = Schema.Struct({
  view: Schema.Literals(["now", "all", "entry", "initiative", "trial"]).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed("now" as const)),
  ),
  entryId: Schema.optionalKey(PromiseEntry.fields.id),
  environmentId: Schema.optionalKey(PieceRef.fields.environmentId),
  initiative: Schema.optionalKey(PieceRef.fields.initiative),
  page: Schema.optionalKey(PositiveInt),
  from: Schema.optionalKey(LoginReading.fields.readAt),
  to: Schema.optionalKey(LoginReading.fields.readAt),
});
export type ChiefListParameters = typeof ChiefListParameters.Type;

/** What one numbered line, or one piece of a detail view, is about. */
export const ChiefListRef = Schema.Struct({
  line: Schema.optionalKey(PositiveInt),
  title: Schema.optionalKey(Schema.String),
  entryId: Schema.optionalKey(PromiseEntry.fields.id),
  environmentId: Schema.optionalKey(PieceRef.fields.environmentId),
  threadId: Schema.optionalKey(PersonMessage.fields.threadId),
  initiative: Schema.optionalKey(PieceRef.fields.initiative),
  part: Schema.optionalKey(PieceRef.fields.part),
});
export type ChiefListRef = typeof ChiefListRef.Type;

export const ChiefListResult = Schema.Struct({
  text: Schema.String,
  leftOut: NonNegativeInt,
  entry: Schema.optionalKey(PromiseEntry),
  refs: Schema.optionalKey(Schema.Array(ChiefListRef)),
});
export type ChiefListResult = typeof ChiefListResult.Type;

const { n: _askNumber, ...askFields } = PromiseEntry.fields.asks.value.fields;
const {
  endedAt: _endedAt,
  setAt: _setAt,
  setBy: _setBy,
  ...waitFields
} = PieceWaits.fields.waits.value.fields;
const { environmentId: _environmentId, ...waitTarget } = PieceRef.fields;
const absent = Schema.optionalKey(Schema.Never);

const decide = {
  action: Schema.Literal("decide"),
  what: Decision.fields.what,
  until: Decision.fields.until,
};

export const ChiefTrackParameters = Schema.Union([
  Schema.Struct({
    action: Schema.Literal("add"),
    name: PromiseEntry.fields.name,
    asks: Schema.Array(
      Schema.Struct({ ...askFields, remove: Schema.optionalKey(askFields.remove) }),
    ).check(Schema.isBetweenLength(1, 20)),
    links: Schema.optionalKey(PromiseEntry.fields.links),
  }),
  Schema.Struct({
    action: Schema.Literal("link"),
    entryId: PromiseEntry.fields.id,
    links: PromiseEntry.fields.links,
    replaces: Schema.optionalKey(PromiseLink),
  }),
  Schema.Struct({
    ...decide,
    entryId: PromiseEntry.fields.id,
    piece: absent,
    ask: Decision.fields.ask,
  }),
  Schema.Struct({ ...decide, piece: PieceRef, entryId: absent, ask: absent }),
  Schema.Struct({
    action: Schema.Literal("undo"),
    entryId: PromiseEntry.fields.id,
    decisionId: Decision.fields.id,
  }),
]).check(
  Schema.makeFilter(
    (input) =>
      input.action !== "decide" ||
      input.what === "date" ||
      input.until === undefined ||
      "Only a date decision has an end.",
  ),
);
export type ChiefTrackParameters = typeof ChiefTrackParameters.Type;

export const ChiefTrackResult = Schema.Struct({
  say: Schema.String.check(
    Schema.isMaxLength(2000),
    isNonBlank,
    Schema.isPattern(/^[^\r\n\u2028\u2029]+$/u),
  ),
  entryId: PromiseEntry.fields.id,
  heard: Schema.Array(PersonMessage),
});
export type ChiefTrackResult = typeof ChiefTrackResult.Type;

export const PieceWaitParameters = Schema.Union([
  Schema.Struct({ action: Schema.Literal("set"), ...waitTarget, ...waitFields }),
  Schema.Struct({ action: Schema.Literal("end"), ...waitTarget }),
]);
export type PieceWaitParameters = typeof PieceWaitParameters.Type;

export const PieceWaitResult = Schema.Struct({
  say: Schema.String.check(Schema.isMaxLength(2000)),
});
export type PieceWaitResult = typeof PieceWaitResult.Type;
