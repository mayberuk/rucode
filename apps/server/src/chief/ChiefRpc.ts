import type {
  ChiefAnswerReadyInput,
  ChiefForgetInput,
  ChiefPushSubscribeInput,
  ChiefPushUnsubscribeInput,
  ChiefReadMailInput,
  ChiefRememberInput,
  ChiefSwitchCostInput,
  ChiefUndoInput,
  CoordinatorSwitchInput,
} from "@t3tools/contracts/chief";
import { CoordinatorError } from "@t3tools/contracts/coordinator";
import type { PlanSubscribeInput } from "@t3tools/contracts/planCheck";

import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as Option from "effect/Option";

import { BehindProjects } from "./behindProjects.ts";
import * as StopSwitch from "../coordinator/StopSwitch.ts";
import * as PlanCheck from "../planCheck/PlanCheck.ts";
import * as Plan from "../planCheck/service.ts";
import * as UsageService from "../usage/UsageService.ts";
import * as ChiefCards from "./ChiefCards.ts";
import * as ChiefCopies from "./ChiefCopies.ts";
import * as ChiefNotify from "./ChiefNotify.ts";
import * as ChiefService from "./ChiefService.ts";
import * as ChiefSettings from "./ChiefSettings.ts";
import * as Services from "./services.ts";

export const makeHandlers = Effect.gen(function* () {
  const chief = Option.getOrElse(
    yield* Effect.serviceOption(Services.ChiefService),
    () => ChiefService.unavailable,
  );
  const cards = Option.getOrElse(
    yield* Effect.serviceOption(Services.ChiefCards),
    () => ChiefCards.unavailable,
  );
  const copies = Option.getOrElse(
    yield* Effect.serviceOption(Services.ChiefCopies),
    () => ChiefCopies.unavailable,
  );
  const settings = Option.getOrElse(
    yield* Effect.serviceOption(Services.ChiefSettings),
    () => ChiefSettings.unavailable,
  );
  const notify = Option.getOrElse(
    yield* Effect.serviceOption(Services.ChiefNotify),
    () => ChiefNotify.unavailable,
  );
  const stopSwitch = Option.getOrElse(
    yield* Effect.serviceOption(Services.StopSwitch),
    () => StopSwitch.unavailable,
  );
  const plans = Option.getOrElse(
    yield* Effect.serviceOption(Plan.PlanCheck),
    () => PlanCheck.unavailable,
  );
  const records = Option.getOrUndefined(yield* Effect.serviceOption(Services.ChiefRecords));
  const usage = Option.getOrUndefined(yield* Effect.serviceOption(UsageService.UsageService));

  // A model that has nothing of the chat cached writes the whole context once.
  const switchCost = ({ model, driver, contextTokens }: ChiefSwitchCostInput) =>
    usage === undefined
      ? Effect.succeed({ usd: null })
      : usage
          .priceTokens({
            model,
            driver,
            totals: {
              uncachedInputTokens: 0,
              cachedInputTokens: 0,
              cacheCreationTokens: contextTokens,
              outputTokens: 0,
              reasoningTokens: 0,
            },
          })
          .pipe(
            Effect.map(({ costSource, costUsd }) => ({
              usd: costSource === "unpriced" ? null : costUsd,
            })),
            Effect.orElseSucceed(() => ({ usd: null })),
          );
  const behind = Option.getOrUndefined(yield* Effect.serviceOption(BehindProjects));
  return {
    [WS_METHODS.chiefSubscribe]: () => chief.snapshot,
    [WS_METHODS.chiefBehindProjects]: () => behind?.changes ?? Stream.succeed([]),
    [WS_METHODS.chiefCreate]: chief.create,
    [WS_METHODS.chiefUpdate]: chief.update,
    [WS_METHODS.chiefAnswer]: cards.answer,
    [WS_METHODS.chiefChangeAnswer]: cards.changeAnswer,
    [WS_METHODS.chiefLater]: cards.later,
    [WS_METHODS.chiefBringBack]: cards.bringBack,
    [WS_METHODS.chiefAcceptAlways]: cards.acceptAlways,
    [WS_METHODS.chiefSendDraft]: cards.sendDraft,
    [WS_METHODS.chiefAnswerReady]: (input: ChiefAnswerReadyInput) =>
      cards.answerReady(input).pipe(Effect.as({})),
    [WS_METHODS.chiefUndo]: ({ doneId }: ChiefUndoInput) => settings.undo(doneId),
    [WS_METHODS.chiefRemember]: (input: ChiefRememberInput) =>
      records?.memories.put(input) ?? Services.notAvailable(),
    [WS_METHODS.chiefForget]: ({ memoryId }: ChiefForgetInput) =>
      (records?.memories.forget(memoryId) ?? Services.notAvailable()).pipe(Effect.as({})),
    [WS_METHODS.chiefReadMail]: (input: ChiefReadMailInput) =>
      records?.mail.read(input) ?? Services.notAvailable(),
    [WS_METHODS.chiefChangeCopy]: copies.change,
    [WS_METHODS.chiefPushKey]: () => notify.publicKey,
    [WS_METHODS.chiefPushSubscribe]: (input: ChiefPushSubscribeInput) =>
      notify.subscribe(input).pipe(Effect.as({})),
    [WS_METHODS.chiefPushUnsubscribe]: (input: ChiefPushUnsubscribeInput) =>
      notify.unsubscribe(input).pipe(Effect.as({})),
    [WS_METHODS.chiefSwitchCost]: switchCost,
    [WS_METHODS.coordinatorSwitch]: ({ on }: CoordinatorSwitchInput) =>
      stopSwitch.set(on).pipe(
        Effect.mapError(
          ({ reason, detail }) =>
            new CoordinatorError({
              reason: reason === "not-available" ? "not_configured" : "store_failed",
              detail,
            }),
        ),
        Effect.as({}),
      ),
    [WS_METHODS.plansSubscribe]: ({ threadId }: PlanSubscribeInput) => plans.state(threadId),
    [WS_METHODS.plansStart]: plans.start,
    [WS_METHODS.plansStop]: plans.stop,
  };
});
