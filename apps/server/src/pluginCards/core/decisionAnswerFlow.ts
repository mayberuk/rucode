import { CommandId, MessageId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  PluginCardError,
  type PluginDecisionAnswerInput,
  type PluginDecisionAnswerResult,
} from "@t3tools/contracts/pluginCards";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Scope from "effect/Scope";

import { LaunchFence, refuseLaunch } from "../../launchFence/LaunchFence.ts";
import {
  ExternalSessionHolds,
  externalSessionHeldMessage,
} from "../../orchestration-v2/ExternalSessionHolds.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as ProcessRunner from "../../processRunner.ts";
import { answerDecisionByButton } from "../../questions/dpQuestions.ts";
import { decisionRefusal } from "../dispatch/decisionAnswer.ts";
import {
  canonicalDecisionCardId,
  type DispatchDecisionSource,
} from "../dispatch/decisionSource.ts";
import { locateDp } from "../runs/dpCommand.ts";
import { PluginThreadIndex } from "./PluginThreadIndex.ts";

const CHAT_NOT_CONFIRMED =
  "Your answer is recorded, but we could not confirm this chat received it. If it does not show here, send a message so the agent carries on.";

const refuse = (reason: PluginCardError["reason"], detail?: string) =>
  Effect.fail(new PluginCardError(detail === undefined ? { reason } : { reason, detail }));

export const make = Effect.fn("PluginCards.makeDecisionAnswerFlow")(function* (
  decisions: DispatchDecisionSource,
  /** True when the card as placed in that chat is a decision it may answer. */
  ownsDecision: (threadId: ThreadId, cardId: string) => Effect.Effect<boolean>,
) {
  const threadManagement = yield* ThreadManagementService.ThreadManagementService;
  const index = yield* PluginThreadIndex;
  const holds = yield* ExternalSessionHolds;
  const launchFence = yield* LaunchFence;
  const path = yield* Path.Path;
  const scope = yield* Scope.Scope;
  /** What finding and running dp needs. */
  const dpHost = yield* Effect.context<
    ProcessRunner.ProcessRunner | FileSystem.FileSystem | Path.Path
  >();

  const claims = new Set<string>();
  let attempts = 0;

  const startAnswer = Effect.fnUntraced(function* (
    input: PluginDecisionAnswerInput,
    cardId: string,
  ) {
    const { optionKey, threadId } = input;
    const found = yield* decisions.findDecision(cardId);
    if (found === null) return yield* refuse("unknown-card");
    const { record: decision } = found;
    // Read here, not from the card: a hold that began after the card was drawn must still stop the answer.
    const holder = holds.heldBy(threadId);
    if (holder !== null) return yield* refuse("terminal-only", externalSessionHeldMessage(holder));
    if ((yield* index.claudeTranscript(threadId)) === null) return yield* refuse("terminal-only");
    if (!(yield* ownsDecision(threadId, cardId))) return yield* refuse("not-this-chat");
    if (decision.state !== "open") return yield* refuse("decision-closed");
    const option = decision.options.find((candidate) => candidate.key === optionKey);
    if (option === undefined) return yield* refuse("unknown-option");
    if ((yield* locateDp.pipe(Effect.provideContext(dpHost))) === null) {
      return yield* refuse("dp-missing");
    }
    const shell = yield* threadManagement
      .getThreadShell(threadId)
      .pipe(Effect.orElseSucceed(() => null));
    if (shell === null) return yield* refuse("not-this-chat");
    // A paused server would record the answer and then fail to tell the thread.
    yield* refuseLaunch.pipe(
      Effect.provideService(LaunchFence, launchFence),
      Effect.mapError(
        (cause) => new PluginCardError({ reason: "unavailable", detail: cause.message, cause }),
      ),
    );

    const attemptId = `${yield* Clock.currentTimeMillis}-${++attempts}`;
    const clearProgress = decisions.setProgress(threadId, cardId, null);
    const setProgress = (status: "recording" | "failed", failure?: PluginCardError) =>
      decisions.setProgress(threadId, cardId, {
        attemptId,
        optionKey,
        status,
        reason: failure?.reason ?? null,
        detail: failure?.detail ?? null,
      });

    // Record before posting: dp takes no chat message as proof for a guarded decision, and a
    // refused answer must not leave an approval in the chat.
    return yield* Effect.gen(function* () {
      yield* setProgress("recording");
      yield* answerDecisionByButton(decision, optionKey).pipe(
        Effect.provideContext(dpHost),
        Effect.mapError(decisionRefusal),
        Effect.tapError((error) => setProgress("failed", error)),
      );
      yield* clearProgress;

      const sent = yield* threadManagement
        .sendToThread({
          projectId: shell.projectId,
          commandId: CommandId.make(`server:plugin-decision:${decision.id}:${attemptId}`),
          threadId,
          messageId: MessageId.make(`message:plugin-decision:${decision.id}:${attemptId}`),
          text: `Decision ${decision.id}: ${option.label} (${option.key})`,
          attachments: [],
          mode: "auto",
          createdBy: "user",
          creationSource: "web",
        })
        .pipe(
          // Same ids each time, so a send that did commit is replayed rather than repeated.
          Effect.retry({ times: 2 }),
          Effect.tapError((error) =>
            Effect.logWarning("could not confirm a chat received its recorded decision", {
              threadId,
              decisionId: decision.id,
              error: error._tag,
            }),
          ),
          Effect.mapError(
            (cause) =>
              new PluginCardError({ reason: "message-refused", detail: CHAT_NOT_CONFIRMED, cause }),
          ),
        );
      return {
        delivery: sent.delivery === "queued" ? "queued" : "started",
      } satisfies PluginDecisionAnswerResult;
    }).pipe(
      Effect.onInterrupt(() =>
        clearProgress.pipe(
          Effect.andThen(
            Effect.logWarning("interrupted while answering a decision; its chat may not know", {
              threadId,
              decisionId: decision.id,
            }),
          ),
        ),
      ),
    );
  });

  const answer = Effect.fn("PluginCards.answerDecision")(function* (
    input: PluginDecisionAnswerInput,
  ) {
    const cardId = canonicalDecisionCardId(input.cardId, path);
    if (cardId === null) return yield* refuse("unknown-card");
    const claim = Effect.suspend(() => {
      if (claims.has(cardId)) return refuse("answer-in-progress");
      claims.add(cardId);
      return Effect.void;
    });
    // Forked so a disconnected client cannot leave a recorded answer untold.
    const worker = yield* Effect.acquireUseRelease(
      claim,
      () => startAnswer(input, cardId),
      () => Effect.sync(() => void claims.delete(cardId)),
    ).pipe(Effect.forkIn(scope));
    return yield* Fiber.join(worker);
  });

  return { answer };
});
