import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  DispatchInstruction,
  DispatchInstructionEntry,
  DispatchInstructionGiveInput,
  DispatchInstructionGiveResult,
  DispatchInstructionList,
  DispatchInstructionPreview,
  DispatchInstructionPreviewInput,
  DispatchInstructionRpcError,
  DispatchInstructionSubscribeInput,
} from "@t3tools/contracts/dispatchInstruction";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";

import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { dispatchInitiativesRoot } from "../pluginCards/dispatch/liveRegistry.ts";
import { makeDirectoryWatcher } from "../pluginCards/sources/shared/directoryWatcher.ts";
import * as ProcessRunner from "../processRunner.ts";
import {
  dispatchInstructionIds,
  DpInstructionGive,
  DpInstructionList,
  DpInstructionPreview,
  instructionFailure,
  instructionMessage,
  operatorArgs,
  runDpInstruction,
  toDispatchInstruction,
  toDispatchInstructionEntry,
  toDispatchInstructionPreview,
} from "./dpInstructionCli.ts";

const SIGNAL_FILE = ".signal";
const SIGNAL_DEBOUNCE = Duration.millis(250);
const RECONCILE_INTERVAL = Duration.seconds(60);

type InstructionDelivery = {
  readonly delivery: ThreadManagement.ThreadManagementSendResult["delivery"] | "failed";
  readonly message: string | null;
};

export class DispatchInstructions extends Context.Service<
  DispatchInstructions,
  {
    readonly preview: (
      input: DispatchInstructionPreviewInput,
    ) => Effect.Effect<DispatchInstructionPreview, DispatchInstructionRpcError>;
    /** Records the instruction with dp; it does not tell the thread. */
    readonly record: (
      input: DispatchInstructionGiveInput,
    ) => Effect.Effect<
      { readonly instruction: DispatchInstruction; readonly duplicate: boolean },
      DispatchInstructionRpcError
    >;
    /** Sends dp's pointer message for a recorded instruction; a failure is a value, never an error. */
    readonly deliver: (
      instruction: Pick<DispatchInstruction, "id" | "run" | "threadId" | "kind">,
    ) => Effect.Effect<InstructionDelivery>;
    readonly list: (
      slug: string,
      threadId: ThreadId | null,
    ) => Effect.Effect<ReadonlyArray<DispatchInstructionEntry>, DispatchInstructionRpcError>;
    /** A failed read emits nothing, so the last good list stays on screen. */
    readonly lists: (
      slug: string,
      threadId: ThreadId | null,
    ) => Stream.Stream<DispatchInstructionList>;
  }
>()("t3/dispatchInstruction/DispatchInstructions") {}

const operatorAccount = HostProcess.Username.pipe(
  Effect.filterOrFail(
    (username): username is string => username !== null,
    () => instructionFailure("failed", "Could not determine this machine's login."),
  ),
);

const instructionArgs = (
  verb: "preview" | "give",
  { slug, threadId, kind }: DispatchInstructionPreviewInput,
  account: string,
) => [
  "instruction",
  verb,
  slug,
  `--thread=${threadId}`,
  `--kind=${kind}`,
  "--text-file=-",
  `--account=${account}`,
];

const make = Effect.gen(function* () {
  const threads = yield* ThreadManagement.ThreadManagementService;
  const path = yield* Path.Path;
  const dpServices = (yield* Effect.context<
    ProcessRunner.ProcessRunner | FileSystem.FileSystem | Path.Path
  >()).pipe(
    Context.pick(
      ProcessRunner.ProcessRunner,
      FileSystem.FileSystem,
      Path.Path,
      HostProcess.Environment,
      HostProcess.HomeDirectory,
      HostProcess.Platform,
      HostProcess.Username,
    ),
  );
  const provide = Effect.provide(dpServices);
  const instructionsDir = path.join(yield* dispatchInitiativesRoot, ".instructions");
  const watcher = yield* makeDirectoryWatcher({
    debounce: SIGNAL_DEBOUNCE,
    accept: (_dir, fileName) => fileName === SIGNAL_FILE,
  });

  const list = Effect.fn("DispatchInstructions.list")(function* (
    slug: string,
    threadId: ThreadId | null,
  ) {
    const reply = yield* runDpInstruction({
      args: [
        "instruction",
        "list",
        slug,
        ...(threadId === null ? [] : [`--thread=${threadId}`]),
        "--json",
      ],
      type: "instruction-list",
      schema: DpInstructionList,
    });
    return reply.instructions.map(toDispatchInstructionEntry);
  }, provide);

  return DispatchInstructions.of({
    preview: Effect.fn("DispatchInstructions.preview")(function* (input) {
      const account = yield* operatorAccount;
      const preview = yield* runDpInstruction({
        args: [...instructionArgs("preview", input, account), "--json"],
        type: "instruction-preview",
        schema: DpInstructionPreview,
        stdin: input.text,
      });
      return toDispatchInstructionPreview(preview);
    }, provide),
    record: Effect.fn("DispatchInstructions.record")(function* (input) {
      const account = yield* operatorAccount;
      const give = runDpInstruction({
        args: [
          ...instructionArgs("give", input, account),
          `--request-id=${input.requestId}`,
          ...operatorArgs(input.confirm),
          "--json",
        ],
        type: "instruction-give",
        schema: DpInstructionGive,
        stdin: input.text,
      });
      const { instruction, duplicate } = yield* give.pipe(
        Effect.catchIf(
          (error) => error.reason === "locked",
          () => Effect.delay(give, Duration.millis(250)),
        ),
      );
      return { instruction: toDispatchInstruction(instruction), duplicate };
    }, provide),
    deliver: Effect.fn("DispatchInstructions.deliver")(
      function* ({ id, run, threadId, kind }) {
        const shell = yield* threads.getThreadShell(threadId);
        if (shell === null || shell.deletedAt !== null) {
          return { delivery: "failed" as const, message: "thread_missing" };
        }
        const { delivery } = yield* threads.sendToThread({
          ...dispatchInstructionIds(id),
          projectId: shell.projectId,
          threadId,
          text: instructionMessage(run, id, kind),
          attachments: [],
          mode: "auto",
          createdBy: "user",
          creationSource: "server",
        });
        return { delivery, message: null };
      },
      Effect.catch((error) =>
        Effect.succeed({ delivery: "failed" as const, message: error.message }),
      ),
    ),
    list,
    lists: (slug, threadId) =>
      Stream.merge(Stream.tick(RECONCILE_INTERVAL), watcher.changes).pipe(
        Stream.mapEffect(() =>
          watcher.watch(instructionsDir).pipe(
            Effect.andThen(list(slug, threadId)),
            Effect.map((entries): ReadonlyArray<DispatchInstructionList> => [{ slug, entries }]),
            Effect.catch((error) =>
              Effect.logWarning("Could not read dp's instruction list", {
                slug,
                reason: error.reason,
                message: error.message,
              }).pipe(Effect.as([])),
            ),
          ),
        ),
        Stream.flattenIterable,
        Stream.changesWith((left, right) => JSON.stringify(left) === JSON.stringify(right)),
      ),
  });
});

export const layer = Layer.effect(DispatchInstructions, make);

const unavailable = instructionFailure("failed", "Instructions are unavailable on this server.");

export const rpcHandlers = (instructions: Option.Option<DispatchInstructions["Service"]>) => {
  const forSlug = <A>(
    slug: string,
    action: (
      service: DispatchInstructions["Service"],
    ) => Effect.Effect<A, DispatchInstructionRpcError>,
  ) =>
    Effect.annotateCurrentSpan({ "dispatch.initiative_slug": slug }).pipe(
      Effect.andThen(
        Option.match(instructions, {
          onNone: () => Effect.fail(unavailable),
          onSome: action,
        }),
      ),
    );
  return {
    [WS_METHODS.dispatchInstructionPreview]: (input: DispatchInstructionPreviewInput) =>
      forSlug(input.slug, (service) => service.preview(input)),
    [WS_METHODS.dispatchInstructionGive]: (input: DispatchInstructionGiveInput) =>
      forSlug(input.slug, (service) =>
        Effect.gen(function* () {
          const { instruction, duplicate } = yield* service.record(input);
          const { delivery, message } = yield* service.deliver(instruction);
          return {
            instruction,
            duplicate,
            delivery,
            deliveryMessage: message,
          } satisfies DispatchInstructionGiveResult;
        }),
      ),
    [WS_METHODS.dispatchInstructionSubscribe]: (input: DispatchInstructionSubscribeInput) =>
      Option.match(instructions, {
        onNone: () => Stream.fail(unavailable),
        onSome: (service) => service.lists(input.slug, input.threadId),
      }),
  } as const;
};
