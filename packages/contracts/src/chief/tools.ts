import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

import { EnvironmentId, NonNegativeInt, ThreadId, isNonBlank } from "../baseSchemas.ts";
import { CoordinatorCall, CoordinatorSnapshot, GrantRequest } from "../coordinator/entities.ts";
import { ReadyToTryReport, ReadyTried } from "../coordinator/tools.ts";
import { ReadyToTryItem } from "../questionInbox.ts";
import {
  ChiefCard,
  ChiefCardAnswer,
  ChiefCardOption,
  ChiefComingUp,
  ChiefDone,
  ChiefFinished,
  ChiefMemory,
  ChiefMessageDraft,
  ChiefSnapshot,
  ChiefWorkRef,
} from "./entities.ts";
import { ChiefAnswerInput, ChiefCardInput, ChiefRememberInput } from "./rpc.ts";

const NoFields = Schema.Struct({});

export const ChiefOverviewParameters = NoFields;
/** A card sent without its texts, because the whole answer had no room for them. */
const ChiefShortCard = Schema.Struct({
  id: ChiefCard.fields.id,
  short: ChiefCard.fields.short,
  options: Schema.Array(Schema.Struct(Struct.pick(ChiefCardOption.fields, ["key", "label"]))),
});
export const ChiefOverviewResult = Schema.Struct({
  snapshot: Schema.Struct({
    ...ChiefSnapshot.fields,
    cards: Schema.Array(Schema.Union([ChiefCard, ChiefShortCard])).check(Schema.isMaxLength(100)),
  }),
});

const ChiefWorkSummary = Schema.Struct({
  title: Schema.String,
  threadId: ThreadId,
  /** Set only for work on a machine other than its coordinator's. */
  environmentId: Schema.optionalKey(EnvironmentId),
  state: Schema.String,
  waitsFor: Schema.optionalKey(Schema.String),
  finish: Schema.optionalKey(Schema.String),
  money: Schema.optionalKey(Schema.String),
  pullRequests: Schema.optionalKey(Schema.Array(Schema.String)),
});
export type ChiefWorkSummary = typeof ChiefWorkSummary.Type;

const ChiefOpenQuestion = Schema.Struct({
  id: CoordinatorCall.fields.id,
  question: Schema.String,
  options: Schema.optionalKey(CoordinatorCall.fields.options),
  recommended: Schema.optionalKey(Schema.String),
  since: CoordinatorCall.fields.createdAt,
});

export const ChiefCoordinatorSummary = Schema.Struct({
  environmentId: EnvironmentId,
  machine: Schema.String,
  coordinator: Schema.NullOr(Schema.String),
  answered: Schema.Boolean,
  state: Schema.NullOr(CoordinatorSnapshot.fields.runState.schema),
  spentTodayUsd: Schema.NullOr(Schema.Number),
  work: Schema.Array(ChiefWorkSummary),
  questions: Schema.Array(ChiefOpenQuestion),
  callsToReview: NonNegativeInt,
  leftOut: Schema.optionalKey(
    Schema.Struct({
      work: NonNegativeInt,
      questions: Schema.optionalKey(NonNegativeInt),
      readWith: Schema.String,
    }),
  ),
});
export type ChiefCoordinatorSummary = typeof ChiefCoordinatorSummary.Type;

export const ChiefOverviewLeftOut = Schema.Struct({
  done: Schema.optionalKey(NonNegativeInt),
  finished: Schema.optionalKey(NonNegativeInt),
  handedOn: Schema.optionalKey(NonNegativeInt),
  memories: Schema.optionalKey(NonNegativeInt),
  comingUp: Schema.optionalKey(NonNegativeInt),
  cards: Schema.optionalKey(NonNegativeInt),
});

export const ChiefAskParameters = Schema.Struct({
  kind: Schema.optionalKey(Schema.Literals(["question", "confirm"])),
  workspaceId: ChiefCard.fields.workspaceId,
  from: ChiefCard.fields.from,
  short: ChiefCard.fields.short,
  text: ChiefCard.fields.text,
  why: ChiefCard.fields.why,
  options: ChiefCard.fields.options,
  otherwise: ChiefCard.fields.otherwise,
  askAgainAt: ChiefCard.fields.askAgainAt,
  irreversible: ChiefCard.fields.irreversible,
  refs: ChiefCard.fields.refs,
  always: ChiefCard.fields.always,
  touches: ChiefCard.fields.touches.schema.annotate({
    description:
      "What answering sets off: somebody gets a message, it costs money, it changes how something looks, or it starts new work. Empty when none does.",
  }),
  goAhead: Schema.optionalKey(
    Schema.Struct({ optionKey: ChiefCardOption.fields.key, request: GrantRequest }).annotate({
      description:
        "Set when one choice only lets a listed action happen: that choice and the action.",
    }),
  ),
});
export const ChiefAskResult = Schema.Struct({ card: ChiefCard });

export const ChiefConfirmCardParameters = ChiefCardInput;
export const ChiefConfirmCardResult = ChiefAskResult;

export const ChiefWithdrawCardParameters = Schema.Struct({
  ...ChiefCardInput.fields,
  why: ChiefCard.fields.why,
});
export const ChiefWithdrawCardResult = ChiefAskResult;

export const ChiefDraftMessageParameters = Schema.Struct({
  workspaceId: ChiefCard.fields.workspaceId,
  from: ChiefCard.fields.from,
  short: ChiefCard.fields.short,
  draft: ChiefMessageDraft,
  refs: ChiefCard.fields.refs,
});
export const ChiefDraftMessageResult = ChiefAskResult;

export const ChiefApplyReadyParameters = Schema.Struct({
  ...ReadyToTryReport.fields,
  installedOn: Schema.optionalKey(ReadyToTryReport.fields.installedOn),
  threadId: ChiefFinished.fields.threadId,
  picture: ReadyToTryItem.fields.picture.schema.check(isNonBlank),
  tried: Schema.optionalKey(
    ReadyTried.annotate({
      description:
        "Needed unless the person turned it off: who saw the steps work in the installed app (picture the end), or why nobody could (six words).",
    }),
  ),
});
export const ChiefReadyToTryParameters = Schema.Struct({
  ...ChiefApplyReadyParameters.fields,
  environmentId: Schema.optionalKey(EnvironmentId),
});
export const ChiefReadyToTryResult = Schema.Struct({ item: ReadyToTryItem });

export const ChiefRemindInput = ChiefComingUp.mapFields(
  Struct.pick(["at", "title", "workspaceId"]),
);
const doneReminders = Schema.Array(ChiefComingUp.fields.id).check(Schema.isBetweenLength(1, 100));
const absent = Schema.optionalKey(Schema.Never);
export const ChiefRemindParameters = Schema.Union([
  Schema.Struct({ ...ChiefRemindInput.fields, done: Schema.optionalKey(doneReminders) }),
  Schema.Struct({ done: doneReminders, at: absent, title: absent, workspaceId: absent }),
]);
export const ChiefRemindResult = Schema.Struct({
  reminder: Schema.optionalKey(ChiefComingUp),
  /** The reminders that ended. An id that is no longer there is left out. */
  done: Schema.optionalKey(Schema.Array(ChiefComingUp)),
});

export const ChiefRememberParameters = ChiefRememberInput;
export const ChiefRememberResult = Schema.Struct({ memory: ChiefMemory });

export const ChiefAnswerCoordinatorParameters = Schema.Struct({
  ref: ChiefWorkRef,
  answer: ChiefAnswerInput.fields.answer,
});
export const ChiefAnswerCoordinatorResult = Schema.Struct({
  answer: Schema.optionalKey(ChiefCardAnswer),
});

export const ChiefChangeSettingParameters = Schema.Struct({
  environmentId: ChiefWorkRef.fields.environmentId,
  setting: Schema.String.check(Schema.isBetweenLength(1, 256)),
  valueJson: Schema.String.check(Schema.isMaxLength(8000)),
  why: ChiefDone.fields.why,
  ask: Schema.optionalKey(
    Schema.Boolean.annotate({
      description:
        "Ask the person with a card instead of changing it now. Their yes applies the change.",
    }),
  ),
});
export const ChiefChangeSettingResult = Schema.Union([
  Schema.Struct({ done: ChiefDone }),
  Schema.Struct({ comingUp: ChiefComingUp }),
  ChiefAskResult,
]);

export const ChiefReceiveQuestionParameters = Schema.Struct({
  ref: ChiefWorkRef,
  from: ChiefCard.fields.from,
  text: ChiefCard.fields.text,
  why: ChiefCard.fields.why,
  options: ChiefCard.fields.options,
  irreversible: ChiefCard.fields.irreversible,
});
export const ChiefReceiveQuestionResult = NoFields;

export const ChiefReceiveAnswerParameters = Schema.Struct({
  ref: ChiefWorkRef,
  answer: ChiefCardAnswer,
});
export const ChiefReceiveAnswerResult = ChiefAnswerCoordinatorResult;

export const ChiefWorkStateParameters = Schema.Struct({
  ref: ChiefWorkRef,
  more: Schema.optionalKey(Schema.Array(ChiefWorkRef).check(Schema.isMaxLength(99))),
});
const WorkStateEntry = Schema.Struct({
  fingerprint: Schema.NullOr(Schema.String.check(Schema.isBetweenLength(1, 256))),
  ended: Schema.optionalKey(Schema.Literals(["merged", "closed", "answered", "dropped"])),
});
export const ChiefWorkStateResult = Schema.Struct({
  ...WorkStateEntry.fields,
  more: Schema.optionalKey(Schema.Array(WorkStateEntry).check(Schema.isMaxLength(99))),
});

export const ChiefApplySettingParameters = Schema.Struct({
  ...Struct.omit(ChiefChangeSettingParameters.fields, ["environmentId", "ask"]),
  /** Refuse unless the setting still has this value, so an undo keeps a later change. */
  onlyIfJson: Schema.optionalKey(ChiefChangeSettingParameters.fields.valueJson),
});
export const ChiefApplySettingResult = Schema.Struct({ done: ChiefDone });
