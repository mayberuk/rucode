import * as Schema from "effect/Schema";

import { CHIEF_SNAPSHOT_COPY_LIMIT, ChiefCopy } from "./copy.ts";
import {
  EnvironmentId,
  IsoDateTime,
  MessageId,
  ProjectId,
  ThreadId,
  isNonBlank,
} from "../baseSchemas.ts";
import { PromiseChiefs, PromiseMode } from "../promises/entities.ts";
import { CHIEF_RIDE_LIMIT, ChiefRide } from "./mail.ts";
import { CHIEF_SNAPSHOT_WAKE_LIMIT, ChiefWake } from "./wake.ts";

const Text = (max: number) => Schema.String.check(Schema.isMaxLength(max));
const Id = Text(256).check(isNonBlank);
const At = IsoDateTime.check(isNonBlank, Schema.isMaxLength(64));
const Url = Text(2048);
const Title = Text(120);
const Detail = Text(2000);

export const ChiefWorkRef = Schema.Struct({
  environmentId: EnvironmentId.check(Schema.isMaxLength(256)),
  kind: Schema.Literals(["thread", "pull-request", "dispatch-question", "coordinator-call"]),
  id: Id,
  url: Schema.optionalKey(Url),
});
export type ChiefWorkRef = typeof ChiefWorkRef.Type;

export const ChiefCardOption = Schema.Struct({
  key: Id,
  label: Text(40).check(isNonBlank),
  means: Schema.Array(Text(280)).check(Schema.isMaxLength(8)),
  remind: Schema.optionalKey(Schema.Struct({ at: At, title: Title })),
  tells: Schema.optionalKey(Schema.Struct({ who: Title, text: Detail })),
});
export type ChiefCardOption = typeof ChiefCardOption.Type;

export const ChiefCardAnswer = Schema.Struct({
  by: Schema.Literals(["person", "chief", "time"]),
  kind: Schema.Literals(["option", "you-decide", "typed"]),
  optionKey: Schema.NullOr(ChiefCardOption.fields.key),
  text: Schema.NullOr(Detail),
  at: At,
});
export type ChiefCardAnswer = typeof ChiefCardAnswer.Type;

export const ChiefMessageDraft = Schema.Struct({ to: Title, text: Detail });

export const ChiefCard = Schema.Struct({
  id: Id,
  kind: Schema.Literals(["question", "message", "confirm"]),
  workspaceId: Schema.NullOr(Id),
  from: Title,
  short: Text(60),
  text: Detail,
  why: Detail,
  options: Schema.Array(ChiefCardOption).check(Schema.isMaxLength(4)),
  otherwise: Schema.NullOr(Schema.Struct({ optionKey: ChiefCardOption.fields.key, at: At })),
  askAgainAt: Schema.NullOr(At),
  irreversible: Schema.Boolean,
  refs: Schema.Array(ChiefWorkRef).check(Schema.isMaxLength(20)),
  askedAt: At,
  status: Schema.Literals([
    "open",
    "later",
    "hidden",
    "acted",
    "answered",
    "withdrawn",
    "overtaken",
  ]),
  laterUntil: Schema.NullOr(At),
  /** Set while it is unclear whether the question still stands. */
  checking: Schema.optionalKey(Schema.Boolean),
  answer: Schema.NullOr(ChiefCardAnswer),
  always: Schema.NullOr(Schema.Struct({ offer: Title, remember: Text(500) })),
  /** What answering it sets off. Older cards have none. */
  touches: Schema.optionalKey(
    Schema.Array(Schema.Literals(["message", "money", "looks", "new-work"])),
  ),
  draft: Schema.NullOr(ChiefMessageDraft),
}).check(
  Schema.makeFilter((card) => {
    const issues: Schema.FilterIssue[] = [];
    if (card.kind === "message") {
      if (card.options.length !== 0) {
        issues.push({ path: ["options"], issue: "A message must have no options." });
      }
    } else {
      if (card.why.trim() === "") {
        issues.push({ path: ["why"], issue: "A question or confirmation needs a reason." });
      }
      if (card.options.length < 2) {
        issues.push({ path: ["options"], issue: "At least two options are required." });
      }
      if (card.otherwise === null && card.askAgainAt === null) {
        issues.push(
          "An automatic answer (otherwise) or a date to ask again (askAgainAt) is required.",
        );
      }
    }
    if (card.irreversible) {
      if (card.otherwise !== null) {
        issues.push({
          path: ["otherwise"],
          issue: "An irreversible card cannot answer automatically.",
        });
      }
      if (card.always !== null) {
        issues.push({
          path: ["always"],
          issue: "An irreversible card cannot make a standing offer.",
        });
      }
    }
    return issues;
  }),
);
export type ChiefCard = typeof ChiefCard.Type;

export const ChiefComingUp = Schema.Struct({
  id: Id,
  at: At,
  title: Title,
  kind: Schema.Literals(["reminder", "question", "sign-in"]),
  cardId: Schema.NullOr(ChiefCard.fields.id),
  workspaceId: ChiefCard.fields.workspaceId,
});
export type ChiefComingUp = typeof ChiefComingUp.Type;

export const ChiefDone = Schema.Struct({
  id: Id,
  at: At,
  title: Title,
  why: Detail,
  from: Schema.NullOr(Detail),
  to: Schema.NullOr(Detail),
  environmentId: ChiefWorkRef.fields.environmentId,
  undo: Schema.Literals(["available", "done", "none"]),
});
export type ChiefDone = typeof ChiefDone.Type;

const ChiefThreadRef = Schema.Struct({
  environmentId: ChiefWorkRef.fields.environmentId,
  threadId: ThreadId.check(Schema.isMaxLength(256)),
});

export const ChiefFinished = Schema.Struct({
  id: Id,
  at: At,
  title: Title,
  ...ChiefThreadRef.fields,
});
export type ChiefFinished = typeof ChiefFinished.Type;

export const ChiefHandedOn = Schema.Struct({
  messageId: MessageId.check(Schema.isMaxLength(256)),
  at: At,
  threads: Schema.Array(ChiefThreadRef).check(Schema.isMaxLength(20)),
});
export type ChiefHandedOn = typeof ChiefHandedOn.Type;

export const ChiefMemory = Schema.Struct({
  id: Id,
  text: Text(500),
  at: At,
  workspaceId: ChiefCard.fields.workspaceId,
  always: Schema.Boolean,
});
export type ChiefMemory = typeof ChiefMemory.Type;

export const ChiefProfile = Schema.Struct({
  on: Schema.Boolean,
  quiet: Schema.optionalKey(Schema.Boolean),
  createdAt: At,
  maySettings: Schema.Boolean,
  notify: Schema.Literals(["questions", "questions-and-ready", "never"]),
  promises: Schema.optionalKey(PromiseMode),
  /** Whether Chief's chat has the Bird's-eye view. On when missing. */
  birdsEye: Schema.optionalKey(Schema.Boolean),
  /** Chief's panel names a chat's row after the request it works on. On unless set to false. */
  requestNames: Schema.optionalKey(Schema.Boolean),
  /** Chief's panel lists project folders that stay behind. On unless set to false. */
  behindProjects: Schema.optionalKey(Schema.Boolean),
  /** Ready to try says who tried it. On unless set to false. */
  triedFirst: Schema.optionalKey(Schema.Boolean),
});
export type ChiefProfile = typeof ChiefProfile.Type;

export const ChiefRequest = Schema.Struct({
  ...ChiefThreadRef.fields,
  name: Title,
});
export type ChiefRequest = typeof ChiefRequest.Type;

/** A project folder that has missed main for more than a day. */
export const ChiefBehindProject = Schema.Struct({
  projectId: ProjectId,
  name: Schema.String,
  /** When the oldest commit it lacks was made. */
  since: At,
  reason: Schema.Literals([
    "changed-files",
    "local-commits",
    "other-branch",
    "no-upstream",
    "not-pulled",
  ]),
  files: Schema.optionalKey(Schema.Int),
});
export type ChiefBehindProject = typeof ChiefBehindProject.Type;

export const ChiefSnapshot = Schema.Struct({
  chiefThreadId: Schema.NullOr(ChiefThreadRef.fields.threadId),
  profile: Schema.NullOr(ChiefProfile),
  listRunsOn: Schema.optionalKey(PromiseChiefs.fields.chiefs.value.fields.label),
  wakes: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({ runId: ChiefWake.fields.runId, class: ChiefWake.fields.class }),
    ).check(Schema.isMaxLength(CHIEF_SNAPSHOT_WAKE_LIMIT)),
  ),
  rides: Schema.optionalKey(Schema.Array(ChiefRide).check(Schema.isMaxLength(CHIEF_RIDE_LIMIT))),
  /** The open request each linked chat works on. */
  requests: Schema.optionalKey(Schema.Array(ChiefRequest).check(Schema.isMaxLength(500))),
  /** Messages typed in this server's chats that tagged Chief, without those Chief answered. */
  copies: Schema.optionalKey(
    Schema.Array(ChiefCopy).check(Schema.isMaxLength(CHIEF_SNAPSHOT_COPY_LIMIT)),
  ),
  cards: Schema.Array(ChiefCard).check(Schema.isMaxLength(100)),
  comingUp: Schema.Array(ChiefComingUp).check(Schema.isMaxLength(100)),
  done: Schema.Array(ChiefDone).check(Schema.isMaxLength(100)),
  finished: Schema.Array(ChiefFinished).check(Schema.isMaxLength(100)),
  handedOn: Schema.Array(ChiefHandedOn).check(Schema.isMaxLength(100)),
  memories: Schema.Array(ChiefMemory).check(Schema.isMaxLength(200)),
});
export type ChiefSnapshot = typeof ChiefSnapshot.Type;
