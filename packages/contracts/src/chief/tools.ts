import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

import { isNonBlank } from "../baseSchemas.ts";
import { ReadyToTryReport } from "../coordinator/tools.ts";
import { ReadyToTryItem } from "../questionInbox.ts";
import {
  ChiefCard,
  ChiefCardAnswer,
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
export const ChiefOverviewResult = Schema.Struct({ snapshot: ChiefSnapshot });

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

export const ChiefReadyToTryParameters = Schema.Struct({
  ...ReadyToTryReport.fields,
  how: ReadyToTryReport.fields.how.check(isNonBlank),
  installedOn: Schema.optionalKey(ReadyToTryReport.fields.installedOn),
  threadId: ChiefFinished.fields.threadId,
  picture: ReadyToTryItem.fields.picture.schema.check(isNonBlank),
});
export const ChiefReadyToTryResult = Schema.Struct({ item: ReadyToTryItem });

export const ChiefRemindParameters = ChiefComingUp.mapFields(
  Struct.pick(["at", "title", "workspaceId"]),
);
export const ChiefRemindResult = Schema.Struct({ reminder: ChiefComingUp });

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
