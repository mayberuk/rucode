import * as Schema from "effect/Schema";

import {
  EnvironmentId,
  IsoDateTime,
  MessageId,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  ThreadId,
  isNonBlank,
} from "../baseSchemas.ts";
import type { ChiefProfile } from "../chief/entities.ts";

const Text = (max: number) => Schema.String.check(Schema.isMaxLength(max));
const Id = Text(256).check(isNonBlank);
const At = IsoDateTime.check(isNonBlank, Schema.isMaxLength(64));
const Environment = EnvironmentId.check(Schema.isMaxLength(256));
const Thread = ThreadId.check(Schema.isMaxLength(256));
const Label = Text(200);
const Title = Text(300);
const Detail = Text(2000);
const Url = Text(2048);

export const PieceRef = Schema.Struct({
  environmentId: Environment,
  initiative: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u)),
  part: Id,
});
export type PieceRef = typeof PieceRef.Type;

const LinkKind = Schema.Literals(["initiative", "piece", "thread", "pull-request", "note"]);
const LinkId = Url.check(isNonBlank);
export const PromiseLink = Schema.Struct({
  environmentId: Environment,
  kind: LinkKind,
  id: LinkId,
  ask: Schema.optionalKey(PositiveInt),
  replacedBy: Schema.optionalKey(Schema.Struct({ kind: LinkKind, id: LinkId, at: At })),
});
export type PromiseLink = typeof PromiseLink.Type;

export const PersonMessage = Schema.Struct({
  threadId: Thread,
  messageId: MessageId.check(Schema.isMaxLength(256)),
  text: Schema.String,
  at: At,
});
export type PersonMessage = typeof PersonMessage.Type;

export const Decision = Schema.Struct({
  id: Id,
  what: Schema.Literals(["drop", "park", "date", "works"]),
  piece: Schema.optionalKey(PieceRef),
  ask: Schema.optionalKey(PositiveInt),
  links: Schema.Array(PromiseLink),
  until: Schema.optionalKey(At),
  messages: Schema.Array(PersonMessage),
  at: At,
  undone: Schema.optionalKey(Schema.Struct({ at: At, messages: Schema.Array(PersonMessage) })),
}).check(
  Schema.makeFilter(
    ({ piece, ask, links }) =>
      piece === undefined ||
      (ask === undefined && links.length === 0) ||
      "A decision on a piece cannot name an ask or carry links.",
  ),
  Schema.makeFilter(
    ({ what, until }) =>
      what === "date" || until === undefined || "Only a date decision has an end.",
  ),
);
export type Decision = typeof Decision.Type;

const Ask = Schema.Struct({
  n: PositiveInt,
  text: Detail.check(isNonBlank),
  remove: Schema.Boolean,
});

export const PromiseEntry = Schema.Struct({
  id: Id,
  name: Text(60).check(isNonBlank),
  messages: Schema.Array(PersonMessage),
  asks: Schema.Array(Ask),
  links: Schema.Array(PromiseLink),
  decisions: Schema.Array(Decision),
  createdAt: At,
});
export type PromiseEntry = typeof PromiseEntry.Type;

export const WaitReason = Schema.Literals([
  "your-answer",
  "other-person",
  "usage-limit",
  "machine-slot",
  "our-piece",
]);
export type WaitReason = typeof WaitReason.Type;

const PieceWait = Schema.Struct({
  reason: WaitReason,
  need: Schema.optionalKey(Detail),
  person: Schema.optionalKey(Label),
  until: At,
  nextCheckAt: Schema.optionalKey(At),
  setAt: At,
  setBy: Thread,
  endedAt: Schema.optionalKey(At),
});

export const PieceWaits = Schema.Struct({
  initiative: PieceRef.fields.initiative,
  part: PieceRef.fields.part,
  /** The first wait since the last recorded fact, even after that wait ages out of the array. */
  firstSetAt: At,
  /** Oldest first. */
  waits: Schema.Array(PieceWait).check(Schema.isMaxLength(50)),
});
export type PieceWaits = typeof PieceWaits.Type;

const Mark = Schema.Struct({
  state: Schema.Literals(["yes", "no", "cannot-tell"]),
  at: Schema.optionalKey(At),
  detail: Schema.optionalKey(Detail),
});

const requestFields = {
  state: Id,
  checks: Id,
  head: Schema.NullOr(Id),
};

export const PieceFacts = Schema.Struct({
  part: PieceRef.fields.part,
  title: Title,
  repo: Schema.NullOr(Id),
  repoFound: Schema.Boolean,
  stage: Schema.Number,
  status: Text(256),
  dependsOn: Schema.Array(PieceRef.fields.part),
  planned: Schema.Boolean,
  agreed: Schema.NullOr(
    Schema.Struct({
      at: At,
      by: Schema.NullOr(Schema.Literals(["person", "coordinator"])),
      text: Schema.NullOr(Text(65_536)),
      outOfDate: Schema.Boolean,
    }),
  ),
  /** The first run, gate, request or merge for this piece. */
  startedAt: Schema.NullOr(At),
  /** The latest recorded fact. */
  recorded: Schema.NullOr(Schema.Struct({ at: At, what: Detail })),
  /** The last run or gate for this piece. */
  ranAt: Schema.NullOr(At),
  finished: Schema.NullOr(
    Schema.Struct({
      at: At,
      reason: Schema.Literals(["merged", "dropped", "closed"]),
      by: Schema.Literals(["ledger", "pull-request", "final-gate", "branch"]),
    }),
  ),
  request: Schema.NullOr(Schema.Struct({ url: Url, ...requestFields, syncedAt: At })),
  marks: Schema.Struct({ built: Mark, merged: Mark, released: Mark }),
});
export type PieceFacts = typeof PieceFacts.Type;

export const WorkInitiative = Schema.Struct({
  slug: PieceRef.fields.initiative,
  title: Title,
  closed: Schema.Boolean,
  lastEventAt: At,
  paused: Schema.Literals(["yes", "no", "failed"]),
  pieces: Schema.Array(PieceFacts),
});
export type WorkInitiative = typeof WorkInitiative.Type;

export const ChatLine = Schema.Struct({
  threadId: Thread,
  title: Title,
  working: Schema.Boolean,
  at: At,
  asks: Schema.optionalKey(Schema.Struct({ text: Detail, askedAt: At })),
});
export type ChatLine = typeof ChatLine.Type;

const ReadingCall = Schema.Struct({
  id: Id,
  threadId: Schema.NullOr(Thread),
  title: Title,
  question: Detail,
  askedAt: At,
});
const ReadingReady = Schema.Struct({
  threadId: Thread,
  name: Text(60),
  reportedAt: At,
  doneAt: Schema.NullOr(At),
  places: Schema.Array(Schema.Struct({ place: Label, item: Label, ok: Schema.Boolean })),
});

export const LoginReading = Schema.Struct({
  environmentId: Environment,
  label: Label,
  readAt: At,
  version: Text(64),
  failed: Schema.Array(Schema.Struct({ source: Id, why: Detail })),
  initiatives: Schema.Array(WorkInitiative),
  closedEarlier: Schema.Array(Schema.Struct({ slug: WorkInitiative.fields.slug, at: At })),
  waits: Schema.Array(PieceWaits),
  /** Newest first. */
  chats: Schema.Array(ChatLine).check(Schema.isMaxLength(100)),
  calls: Schema.Array(ReadingCall).check(Schema.isMaxLength(50)),
  ready: Schema.Array(ReadingReady).check(Schema.isMaxLength(50)),
  readyLostBefore: Schema.NullOr(At),
  leftOut: Schema.Struct({ chats: NonNegativeInt, calls: NonNegativeInt, ready: NonNegativeInt }),
});
export type LoginReading = typeof LoginReading.Type;

export const KeptReading = Schema.Struct({
  reading: Schema.NullOr(LoginReading),
  receivedAt: Schema.NullOr(At),
  linkedSince: At,
  failedSince: Schema.Record(Schema.String, Schema.Struct({ at: At, why: Detail })),
  requests: Schema.Record(Schema.String, Schema.Struct({ ...requestFields, changedAt: At })),
});
export type KeptReading = typeof KeptReading.Type;

export const ListEvent = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("warning"),
    at: At,
    items: Schema.Array(
      Schema.Struct({
        key: Detail,
        piece: Schema.optionalKey(PieceRef),
        source: Schema.optionalKey(Id),
        nth: Schema.Literals([1, 2]),
        quietSince: At,
        dueAt: At,
        line: Detail,
      }),
    ),
    to: Schema.optionalKey(Thread),
  }),
  Schema.Struct({ type: Schema.Literal("recorded"), piece: PieceRef, at: At, what: Detail }),
  Schema.Struct({
    type: Schema.Literal("outage"),
    environmentId: Environment,
    source: Id,
    startedAt: At,
    endedAt: Schema.NullOr(At),
    why: Detail,
  }),
  Schema.Struct({
    type: Schema.Literal("cut"),
    at: At,
    shown: NonNegativeInt,
    leftOut: NonNegativeInt,
  }),
]);
export type ListEvent = typeof ListEvent.Type;

export const ListLine = Schema.Struct({ key: Detail, text: Detail, facts: Text(16_000) });
export type ListLine = typeof ListLine.Type;

const ViewPost = Schema.Struct({
  id: Id,
  at: At,
  text: Text(16_000),
  changed: Schema.Boolean,
  lines: Schema.Array(ListLine),
  gaps: Schema.Array(ListLine),
  warningId: Schema.NullOr(Id),
});

export const PromiseView = Schema.Struct({
  threadId: Thread,
  projectId: ProjectId.check(Schema.isMaxLength(256)),
  worktreePath: Text(4096),
  createdAt: At,
  made: Schema.Boolean,
  last: Schema.NullOr(ViewPost),
  pending: Schema.NullOr(ViewPost),
  sleepAt: Schema.NullOr(At),
});
export type PromiseView = typeof PromiseView.Type;

export const PromiseMode = Schema.Literals(["off", "trial", "on"]);
export type PromiseMode = typeof PromiseMode.Type;

export const promiseModeOf = (profile: ChiefProfile | null): PromiseMode =>
  profile?.on ? (profile.promises ?? "trial") : "off";

export const PromiseList = Schema.Struct({
  mode: PromiseMode,
  since: At,
  /** When the list last left Off. */
  readingSince: At,
});
export type PromiseList = typeof PromiseList.Type;

const LinkedChief = Schema.Struct({ environmentId: Environment, label: Label, createdAt: At });
export const PromiseChiefs = Schema.Struct({ chiefs: Schema.Array(LinkedChief) });
export type PromiseChiefs = typeof PromiseChiefs.Type;

export function listRunsOn(
  own: { readonly environmentId: EnvironmentId; readonly createdAt: IsoDateTime },
  linked: PromiseChiefs,
): { readonly environmentId: EnvironmentId; readonly label: string } | null {
  let oldest: typeof LinkedChief.Type | null = null;
  for (const chief of linked.chiefs) {
    const current = oldest ?? own;
    const order =
      Date.parse(chief.createdAt) - Date.parse(current.createdAt) ||
      chief.environmentId.localeCompare(current.environmentId);
    if (order < 0) oldest = chief;
  }
  return oldest === null ? null : { environmentId: oldest.environmentId, label: oldest.label };
}
