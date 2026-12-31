import { chiefTellKey, type ChiefWakeCause } from "@t3tools/contracts/chief";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import { SLASH_COMMAND_PATTERN, trimMessageText } from "@t3tools/shared/model";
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
  readonly slashCommand?: true;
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
    const { origin, prompt, origins, said } = result;
    const typed =
      origin.id === run.id &&
      fromPerson(prompt) &&
      (prompt.creationSource === "web" || prompt.creationSource === "mobile") &&
      prompt.scheduledTaskId === undefined;
    const keys = origins.map((turn) => chiefTellKey(turn.userMessageId, turn.threadId));
    const tellKey = keys[0] ?? null;
    const ownAct = said.some(fromPerson) || keys.some((key) => key !== null && carriesAct(key));
    let awaited = keys.some((key) => key?.startsWith("reply-for-person:"));
    if (!ownAct && !awaited) {
      for (const turn of origins) {
        const held = Option.getOrNull(yield* store.getRecord("chief-held", turn.userMessageId));
        if (held?.status === "passed" && held.body.awaited === "person") {
          awaited = true;
          break;
        }
      }
    }
    return {
      cause: ownAct || awaited ? "person" : "agent",
      ownAct,
      typed,
      ...(typed && SLASH_COMMAND_PATTERN.test(trimMessageText(prompt.text))
        ? { slashCommand: true }
        : {}),
      tellKey,
    } satisfies WakeOrigin;
  },
  Effect.catch((error) =>
    Effect.logWarning("Chief could not read what started the turn.", { error }).pipe(
      Effect.as(unknownOrigin),
    ),
  ),
);
