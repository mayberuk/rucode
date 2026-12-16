import {
  type CoordinatorAskWhyInput,
  type CoordinatorCreateInput,
  type CoordinatorUpdateInput,
  type CoordinatorDecideCallInput,
  type CoordinatorGetBoardInput,
  type CoordinatorListCallsInput,
  type CoordinatorListWakesInput,
  type CoordinatorMarkDeadLetterReadInput,
  type CoordinatorRemoveWatchInput,
  type CoordinatorRetireGrantEntryInput,
  type CoordinatorRetireStandingOrderInput,
  type CoordinatorSetCoordinatorThreadInput,
  type CoordinatorSetFlagStatusInput,
  type CoordinatorSetHoldInput,
  type CoordinatorSetRuleEffectInput,
  type CoordinatorSetSettingsInput,
  type CoordinatorSnoozeRuleInput,
  type CoordinatorThreadInput,
  type CoordinatorUpsertGrantEntryInput,
  type CoordinatorUpsertStandingOrderInput,
  WS_METHODS,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import type { CoordinatorCaller, CoordinatorService } from "./CoordinatorService.ts";

const person: CoordinatorCaller = { kind: "person" };

/** Every call arriving here is the signed-in person's; threads reach the service through MCP tools. */
export const makeHandlers = (service: CoordinatorService["Service"]) => ({
  [WS_METHODS.coordinatorSubscribe]: () => service.subscribe(person),
  [WS_METHODS.coordinatorGetBoard]: (input: typeof CoordinatorGetBoardInput.Type) =>
    service.board(person, input),
  [WS_METHODS.coordinatorListCalls]: (input: typeof CoordinatorListCallsInput.Type) =>
    service.listCalls(person, input).pipe(Effect.map((calls) => ({ calls }))),
  [WS_METHODS.coordinatorListWakes]: (input: typeof CoordinatorListWakesInput.Type) =>
    service.listWakes(person, input).pipe(Effect.map((wakes) => ({ wakes }))),
  [WS_METHODS.coordinatorCreate]: (input: CoordinatorCreateInput) => service.create(person, input),
  [WS_METHODS.coordinatorUpdate]: (input: CoordinatorUpdateInput) => service.update(person, input),
  [WS_METHODS.coordinatorStartFresh]: () => service.startFresh(person),
  [WS_METHODS.coordinatorRemove]: () => service.remove(person),
  [WS_METHODS.coordinatorSetCoordinatorThread]: (
    input: typeof CoordinatorSetCoordinatorThreadInput.Type,
  ) => service.setCoordinatorThread(person, input.threadId).pipe(Effect.as({})),
  [WS_METHODS.coordinatorOversee]: (input: typeof CoordinatorThreadInput.Type) =>
    service.oversee(person, { threadId: input.threadId }).pipe(Effect.map((link) => ({ link }))),
  [WS_METHODS.coordinatorRelease]: (input: typeof CoordinatorThreadInput.Type) =>
    service.release(person, input.threadId).pipe(Effect.as({})),
  [WS_METHODS.coordinatorDecideCall]: (input: typeof CoordinatorDecideCallInput.Type) =>
    service.decideCall(person, input.callId, input.decision).pipe(Effect.map((call) => ({ call }))),
  [WS_METHODS.coordinatorAskWhy]: (input: typeof CoordinatorAskWhyInput.Type) =>
    service.askWhy(person, input.callId, input.question).pipe(Effect.map((call) => ({ call }))),
  [WS_METHODS.coordinatorSetRuleEffect]: (input: typeof CoordinatorSetRuleEffectInput.Type) =>
    service.setRuleEffect(person, input.ruleId, input.effect).pipe(Effect.as({})),
  [WS_METHODS.coordinatorSnoozeRule]: (input: typeof CoordinatorSnoozeRuleInput.Type) =>
    service.snoozeRule(person, input.ruleId, input.until).pipe(Effect.as({})),
  [WS_METHODS.coordinatorUpsertGrantEntry]: (input: typeof CoordinatorUpsertGrantEntryInput.Type) =>
    service.upsertGrantEntry(person, input).pipe(Effect.map((entry) => ({ entry }))),
  [WS_METHODS.coordinatorRetireGrantEntry]: (input: typeof CoordinatorRetireGrantEntryInput.Type) =>
    service.retireGrantEntry(person, input.id).pipe(Effect.as({})),
  [WS_METHODS.coordinatorUpsertStandingOrder]: (
    input: typeof CoordinatorUpsertStandingOrderInput.Type,
  ) => service.upsertStandingOrder(person, input).pipe(Effect.map((order) => ({ order }))),
  [WS_METHODS.coordinatorRetireStandingOrder]: (
    input: typeof CoordinatorRetireStandingOrderInput.Type,
  ) => service.retireStandingOrder(person, input.id).pipe(Effect.as({})),
  [WS_METHODS.coordinatorRemoveWatch]: (input: typeof CoordinatorRemoveWatchInput.Type) =>
    service.removeWatch(person, input.id).pipe(Effect.as({})),
  [WS_METHODS.coordinatorSetHold]: (input: typeof CoordinatorSetHoldInput.Type) =>
    service
      .setHold(
        person,
        input.hold === null
          ? { threadId: input.threadId, clear: true }
          : { threadId: input.threadId, until: input.hold.until, reason: input.hold.reason },
      )
      .pipe(Effect.as({})),
  [WS_METHODS.coordinatorSetSettings]: (input: typeof CoordinatorSetSettingsInput.Type) =>
    service.setSettings(person, input).pipe(Effect.as({})),
  [WS_METHODS.coordinatorSetFlagStatus]: (input: typeof CoordinatorSetFlagStatusInput.Type) =>
    service.setFlagStatus(person, input).pipe(Effect.as({})),
  [WS_METHODS.coordinatorMarkDeadLetterRead]: (
    input: typeof CoordinatorMarkDeadLetterReadInput.Type,
  ) => service.markDeadLetterRead(person, input.id).pipe(Effect.as({})),
});
