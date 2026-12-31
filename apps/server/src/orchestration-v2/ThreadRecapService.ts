import { TextGenerationError } from "@t3tools/contracts/git";
import {
  type ThreadRecap,
  ThreadRecapError,
  type ThreadRecapGenerateInput,
} from "@t3tools/contracts/threadRecap";
import { formatThreadRecapContext } from "@t3tools/provider-core/server/threadRecapContext";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { resolveThreadRecapModelSelection } from "@t3tools/shared/serverSettings";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";

export class ThreadRecapService extends Context.Service<
  ThreadRecapService,
  {
    readonly generate: (
      input: ThreadRecapGenerateInput,
    ) => Effect.Effect<ThreadRecap, ThreadRecapError>;
  }
>()("t3/orchestration-v2/ThreadRecapService") {}

const NO_MODEL_DETAIL =
  /provider cannot|^No text generation provider|^No provider instance registered/u;

const readFailure = (detail: string) => () => new ThreadRecapError({ reason: "failed", detail });

const make = Effect.gen(function* () {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const textGeneration = yield* TextGeneration.TextGeneration;
  const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
  const fileSystem = yield* FileSystem.FileSystem;

  const generate: ThreadRecapService["Service"]["generate"] = Effect.fn(
    "ThreadRecapService.generate",
  )(function* ({ threadId }) {
    const { thread, messages } = yield* threads
      .getThreadRecords(threadId, ["messages"], { messageRoles: ["user", "assistant"] })
      .pipe(Effect.mapError(readFailure("Could not read this thread.")));
    const finishedMessages = messages
      .filter((message) => !message.streaming)
      .sort(
        (left, right) =>
          DateTime.toEpochMillis(left.createdAt) - DateTime.toEpochMillis(right.createdAt),
      );
    const recapContext = formatThreadRecapContext(finishedMessages);
    const newestMessage = finishedMessages.findLast(
      ({ id }) => id === recapContext.newestMessageId,
    );
    if (newestMessage === undefined) {
      return yield* new ThreadRecapError({
        reason: "no-messages",
        detail: "This thread has no messages to recap yet.",
      });
    }

    const project = yield* projects
      .get(thread.projectId)
      .pipe(Effect.mapError(readFailure("Could not read this thread's project.")));
    if (Option.isNone(project)) {
      return yield* new ThreadRecapError({
        reason: "failed",
        detail: "This thread's project no longer exists.",
      });
    }
    const settings = resolveProjectSettings(
      yield* serverSettings.getSettings.pipe(
        Effect.mapError(readFailure("Could not read settings.")),
      ),
      thread.projectId,
    ).settings;
    const modelSelection = resolveThreadRecapModelSelection(
      settings,
      yield* providerRegistry.getProviders,
    );
    // Storage cleanup removes worktrees but keeps the path; CLIs cannot spawn in a missing cwd.
    const worktreePath = thread.worktreePath;
    const worktreeExists =
      worktreePath !== null &&
      (yield* fileSystem.exists(worktreePath).pipe(Effect.orElseSucceed(() => false)));

    const recap = yield* (
      textGeneration.generateThreadRecap?.({
        cwd: worktreeExists ? worktreePath : project.value.workspaceRoot,
        context: recapContext.context,
        includedMessageCount: recapContext.includedMessageCount,
        totalMessageCount: recapContext.totalMessageCount,
        projectTitle: project.value.title,
        modelSelection,
        projectId: thread.projectId,
      }) ??
      Effect.fail(
        new TextGenerationError({
          operation: "generateThreadRecap",
          detail:
            "This model's provider cannot write thread recaps. Choose another model for thread recaps in Settings.",
        }),
      )
    ).pipe(
      Effect.tapError((error) =>
        Effect.logWarning("Thread recap generation failed", { threadId, detail: error.detail }),
      ),
      Effect.mapError(
        (error) =>
          new ThreadRecapError({
            reason: NO_MODEL_DETAIL.test(error.detail) ? "no-model" : "failed",
            detail: error.detail,
          }),
      ),
    );

    return {
      about: recap.about,
      decided: recap.decided,
      open: recap.open,
      lastAsk: recap.lastAsk,
      lastReply: recap.lastReply,
      newestMessageId: newestMessage.id,
      newestMessageAt: DateTime.formatIso(newestMessage.createdAt),
      includedMessageCount: recapContext.includedMessageCount,
      totalMessageCount: recapContext.totalMessageCount,
      modelSelection,
      generatedAt: DateTime.formatIso(yield* DateTime.now),
    };
  });

  return ThreadRecapService.of({ generate });
});

export const layer = Layer.effect(ThreadRecapService, make);
