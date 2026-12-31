import type { EnvironmentId, MessageId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  ChiefError,
  type ChiefAnswerCoordinatorParameters,
  type ChiefAnswerInput,
  type ChiefAnswerReadyInput,
  type ChiefApplyReadyParameters,
  type ChiefApplySettingParameters,
  type ChiefAskParameters,
  type ChiefCard,
  type ChiefCardInput,
  type ChiefChangeCopyInput,
  type ChiefChangeSettingParameters,
  type ChiefChangeSettingResult,
  type ChiefComingUp,
  type ChiefCopy,
  type ChiefCopyState,
  type ChiefCopyUpdateParameters,
  type ChiefCreateInput,
  type ChiefDone,
  type ChiefDraftMessageParameters,
  type ChiefFinished,
  type ChiefHandedOn,
  type ChiefLaterInput,
  type ChiefMemory,
  type ChiefOpenDetailsResult,
  type ChiefProfile,
  type ChiefPushKeyResult,
  type ChiefPushSubscribeInput,
  type ChiefPushUnsubscribeInput,
  type ChiefReadMailInput,
  type ChiefReadMailResult,
  type ChiefReadyToTryParameters,
  type ChiefReadyToTryResult,
  type ChiefReceiveAnswerParameters,
  type ChiefReceiveCopyParameters,
  type ChiefReceiveCopyResult,
  type ChiefReceiveQuestionParameters,
  type ChiefRememberInput,
  type ChiefRemindInput,
  type ChiefSnapshot,
  type ChiefUpdateInput,
  type ChiefWithdrawCardParameters,
  type ChiefWorkRef,
} from "@t3tools/contracts/chief";
import type { CoordinatorThreadBudget } from "@t3tools/contracts/coordinator";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import type * as Stream from "effect/Stream";

import type { ToolCallGate } from "../orchestration-v2/ToolCallGate.ts";

type Result<A> = Effect.Effect<A, ChiefError>;
type Operation<I, A> = (input: I) => Result<A>;

export const notAvailable = Effect.fn("Chief.notAvailable")(() =>
  Effect.fail(new ChiefError({ reason: "not-available", detail: "Chief is not available here." })),
);

export class ChiefService extends Context.Service<
  ChiefService,
  {
    readonly current: Result<{
      readonly environmentId: EnvironmentId;
      readonly threadId: ThreadId;
      readonly on: boolean;
    } | null>;
    readonly snapshot: Stream.Stream<ChiefSnapshot, ChiefError>;
    readonly create: Operation<ChiefCreateInput, { threadId: ThreadId; profile: ChiefProfile }>;
    readonly update: Operation<ChiefUpdateInput, ChiefProfile>;
    readonly tell: (text: string, key: string, onlyTo?: ThreadId) => Result<void>;
    readonly folder: Result<string | null>;
  }
>()("t3/chief/services/ChiefService") {}

export class ChiefWakes extends Context.Service<
  ChiefWakes,
  {
    readonly notice: Operation<
      { readonly threadId: ThreadId; readonly runId: RunId; readonly text: string },
      { readonly shown: true } | { readonly shown: false; readonly reason: string }
    >;
  }
>()("t3/chief/services/ChiefWakes") {}

/** Messages a person tagged Chief in, from the chat they were typed in and back. */
export class ChiefCopies extends Context.Service<
  ChiefCopies,
  {
    readonly change: Operation<ChiefChangeCopyInput, ChiefCopy>;
    /** The rest run between the message's server and Chief's, or within one that is both. */
    readonly receive: Operation<ChiefReceiveCopyParameters, typeof ChiefReceiveCopyResult.Type>;
    readonly stop: (messageId: MessageId, from: EnvironmentId) => Result<ChiefCopyState>;
    readonly update: (input: ChiefCopyUpdateParameters, by: EnvironmentId) => Result<void>;
  }
>()("t3/chief/services/ChiefCopies") {}

export interface SettingProposal {
  readonly setting: string;
  readonly from: string;
  readonly to: string;
}

/** Only Chief's own tool has to say what a question sets off; other questions go unmarked. */
type AskInput = Omit<typeof ChiefAskParameters.Type, "touches"> &
  Partial<Pick<typeof ChiefAskParameters.Type, "touches">>;

export class ChiefCards extends Context.Service<
  ChiefCards,
  {
    readonly ask: Operation<AskInput, ChiefCard>;
    readonly askSetting: (
      input: AskInput,
      proposal: SettingProposal,
    ) => Result<ChiefCard>;
    readonly claimSetting: (
      cardId: string,
      answeredAt: string,
    ) => Result<{ card: ChiefCard; proposal: SettingProposal } | null>;
    readonly unsettledSettings: Result<
      ReadonlyArray<{ card: ChiefCard; proposal: SettingProposal; claimed: boolean }>
    >;
    readonly settleSetting: (cardId: string) => Result<void>;
    readonly confirm: Operation<ChiefCardInput, ChiefCard>;
    readonly withdraw: Operation<typeof ChiefWithdrawCardParameters.Type, ChiefCard>;
    readonly answer: Operation<ChiefAnswerInput, ChiefCard>;
    readonly changeAnswer: Operation<ChiefCardInput, ChiefCard>;
    readonly later: Operation<ChiefLaterInput, ChiefCard>;
    readonly bringBack: Operation<ChiefCardInput, ChiefCard>;
    readonly acceptAlways: Operation<ChiefCardInput, ChiefMemory>;
    readonly answerReady: Operation<ChiefAnswerReadyInput, void>;
    readonly draft: Operation<typeof ChiefDraftMessageParameters.Type, ChiefCard>;
    readonly sendDraft: Operation<ChiefCardInput, ChiefCard>;
    readonly readyToTry: Operation<
      typeof ChiefReadyToTryParameters.Type,
      typeof ChiefReadyToTryResult.Type
    >;
    readonly applyReady: Operation<
      typeof ChiefApplyReadyParameters.Type,
      typeof ChiefReadyToTryResult.Type
    >;
    readonly answerCoordinator: Operation<typeof ChiefAnswerCoordinatorParameters.Type, void>;
    readonly receiveQuestion: Operation<typeof ChiefReceiveQuestionParameters.Type, void>;
    readonly receiveAnswer: Operation<typeof ChiefReceiveAnswerParameters.Type, void>;
    readonly open: Result<ReadonlyArray<ChiefCard>>;
    readonly changes: Stream.Stream<ChiefCard>;
  }
>()("t3/chief/services/ChiefCards") {}

export class WorkState extends Context.Service<
  WorkState,
  {
    readonly read: Operation<
      ReadonlyArray<ChiefWorkRef>,
      ReadonlyArray<{
        readonly ref: ChiefWorkRef;
        readonly fingerprint: string;
        readonly ended: "merged" | "closed" | "answered" | "dropped" | null;
        readonly known: boolean;
      }>
    >;
    readonly changes: Stream.Stream<ChiefWorkRef>;
  }
>()("t3/chief/services/WorkState") {}

export class ChiefDirectory extends Context.Service<
  ChiefDirectory,
  {
    /** This server's Chief, on or off. A null profile means the chat was named but never set up. */
    readonly here: Result<{
      readonly thread: OrchestrationV2ThreadShell;
      readonly profile: ChiefProfile | null;
    } | null>;
    readonly find: Result<
      | { readonly place: "here" }
      | { readonly place: "linked"; readonly environmentId: EnvironmentId }
      | null
    >;
  }
>()("t3/chief/services/ChiefDirectory") {}

export class ChiefTurn extends Context.Service<
  ChiefTurn,
  {
    readonly beforeTool: (typeof ToolCallGate)["Service"]["check"];
    readonly handedOn: Operation<ChiefHandedOn, void>;
    readonly finished: Operation<ChiefFinished, void>;
  }
>()("t3/chief/services/ChiefTurn") {}

export class ChiefRecords extends Context.Service<
  ChiefRecords,
  {
    readonly done: {
      readonly append: Operation<ChiefDone, ChiefDone>;
      readonly undo: Operation<string, ChiefDone>;
      readonly list: Result<ReadonlyArray<ChiefDone>>;
    };
    readonly comingUp: {
      readonly put: Operation<ChiefComingUp, ChiefComingUp>;
      readonly remind: Operation<typeof ChiefRemindInput.Type, ChiefComingUp>;
      /** Ends reminders that are dealt with, and gives back the ones it found. */
      readonly finish: Operation<ReadonlyArray<string>, ReadonlyArray<ChiefComingUp>>;
      readonly remove: Operation<string, void>;
      readonly list: Result<ReadonlyArray<ChiefComingUp>>;
    };
    readonly memories: {
      readonly put: Operation<ChiefRememberInput & { readonly always?: boolean }, ChiefMemory>;
      readonly forget: Operation<string, void>;
      readonly list: Result<ReadonlyArray<ChiefMemory>>;
    };
    readonly mail: {
      readonly openDetails: Operation<ReadonlyArray<string>, ChiefOpenDetailsResult>;
      readonly read: Operation<ChiefReadMailInput, ChiefReadMailResult>;
    };
  }
>()("t3/chief/services/ChiefRecords") {}

export class ChiefSettings extends Context.Service<
  ChiefSettings,
  {
    readonly change: Operation<
      typeof ChiefChangeSettingParameters.Type,
      typeof ChiefChangeSettingResult.Type
    >;
    readonly apply: Operation<typeof ChiefApplySettingParameters.Type, ChiefDone>;
    readonly undo: Operation<string, ChiefDone>;
  }
>()("t3/chief/services/ChiefSettings") {}

export class ChiefNotify extends Context.Service<
  ChiefNotify,
  {
    readonly subscribe: Operation<ChiefPushSubscribeInput, void>;
    readonly unsubscribe: Operation<ChiefPushUnsubscribeInput, void>;
    readonly publicKey: Result<ChiefPushKeyResult>;
  }
>()("t3/chief/services/ChiefNotify") {}

export class StopSwitch extends Context.Service<
  StopSwitch,
  {
    readonly state: Result<"on" | "limit" | "stopping" | "off">;
    readonly set: Operation<boolean, void>;
    readonly mayStart: Result<
      { readonly allowed: true } | { readonly allowed: false; readonly reason: string }
    >;
  }
>()("t3/chief/services/StopSwitch") {}

type Planned = Pick<CoordinatorThreadBudget, "highMinutes" | "highUsd"> & {
  readonly finishBy: string | null;
};

export class DriverBudgets extends Context.Service<
  DriverBudgets,
  {
    /** A new limit counts from `since`, or from now. */
    readonly attach: (threadId: ThreadId, planned: Planned, since?: string) => Result<void>;
    readonly planned: Operation<ThreadId, Planned | null>;
  }
>()("t3/chief/services/DriverBudgets") {}
