import {
  chiefTellKey,
  type ChiefWakeCause,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2Run,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import type { CoordinatorStore } from "../persistence/CoordinatorStore.ts";
import { walkTurnOrigin } from "./ChiefTurn.ts";

export type ThreadReader = Pick<ThreadManagementService["Service"], "getThreadRecords">;

export interface WakeOrigin {
  readonly cause: ChiefWakeCause;
  readonly ownAct: boolean;
  readonly typed: boolean;
  readonly tellKey: string | null;
}

const unknownOrigin: WakeOrigin = { cause: "person", ownAct: true, typed: false, tellKey: null };

const fromPerson = (message: OrchestrationV2ConversationMessage) =>
  message.createdBy === "user" &&
  message.senderThreadId === undefined &&
  message.linkedSender === undefined;

const carriesAct = (key: string) =>
  key.startsWith("chief-setting:") ||
  key.startsWith("reply-refused:") ||
  (key.startsWith("chief-answer:") &&
    !key.startsWith("chief-answer:by-time:") &&
    !key.startsWith("chief-answer:by-chief:"));

export const readWakeOrigin = Effect.fn("ChiefWakes.readWakeOrigin")(
  function* (
    { threads, store }: { threads: ThreadReader; store: CoordinatorStore["Service"] },
    run: OrchestrationV2Run,
  ) {
    const result = yield* walkTurnOrigin(run, { purpose: "wake", threads });
    if (!result?.prompt || result.guessed) return unknownOrigin;
    const { origin, prompt, said } = result;
    const typed =
      origin.id === run.id &&
      fromPerson(prompt) &&
      (prompt.creationSource === "web" || prompt.creationSource === "mobile") &&
      prompt.scheduledTaskId === undefined;
    const tellKey = chiefTellKey(origin.userMessageId, origin.threadId);
    const ownAct = said.some(fromPerson) || (tellKey !== null && carriesAct(tellKey));
    let awaited = tellKey?.startsWith("reply-for-person:") === true;
    if (!ownAct && !awaited) {
      const held = Option.getOrNull(yield* store.getRecord("chief-held", origin.userMessageId));
      awaited = held?.status === "passed" && held.body.awaited === "person";
    }
    return {
      cause: ownAct || awaited ? "person" : "agent",
      ownAct,
      typed,
      tellKey,
    } satisfies WakeOrigin;
  },
  Effect.catch((error) =>
    Effect.logWarning("Chief could not read what started the turn.", { error }).pipe(
      Effect.as(unknownOrigin),
    ),
  ),
);
