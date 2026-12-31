import {
  type EnvironmentId,
  type MessageId,
  type SendLaterScheduleInput,
  type SendLaterUpdateInput,
  type ThreadId,
  type UploadChatAttachment,
  WS_METHODS,
} from "@t3tools/contracts";
import { remapComposerContextAttachments } from "@t3tools/shared/composerContextReferences";
import * as Effect from "effect/Effect";
import type { Atom, AtomRegistry } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { persistAttachments } from "../operations/commands.ts";
import { requestGuarded, RpcPermissionGuard } from "../rpc/client.ts";
import { createCommandPermissions } from "./commandPermissions.ts";
import {
  createEnvironmentCommand,
  createEnvironmentRpcCommand,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "./runtime.ts";

/** As a normal send: attachments may still be data URLs, which are stored first. */
export type ScheduleSendLaterInput = Omit<SendLaterScheduleInput, "attachments"> & {
  readonly attachments: ReadonlyArray<
    SendLaterScheduleInput["attachments"][number] | UploadChatAttachment
  >;
};

const scheduleSendLater = Effect.fn("EnvironmentCommands.scheduleSendLater")(function* (
  input: ScheduleSendLaterInput,
) {
  const attachments = yield* persistAttachments(input.threadId, input.messageId, input.attachments);
  const context = remapComposerContextAttachments(input.context, input.attachments, attachments);
  return yield* requestGuarded(WS_METHODS.sendLaterSchedule, {
    ...input,
    attachments,
    ...(context === undefined ? {} : { context }),
  });
});

/** New attachments are stored under the message's chat before the message changes. */
export type UpdateSendLaterInput = Omit<SendLaterUpdateInput, "content"> & {
  readonly threadId: ThreadId;
  readonly content?: Omit<ScheduleSendLaterInput, "messageId" | "threadId" | "sendAt">;
};

const updateSendLater = Effect.fn("EnvironmentCommands.updateSendLater")(function* ({
  threadId,
  content,
  ...input
}: UpdateSendLaterInput) {
  if (content === undefined) return yield* requestGuarded(WS_METHODS.sendLaterUpdate, input);
  const attachments = yield* persistAttachments(threadId, input.messageId, content.attachments);
  const context = remapComposerContextAttachments(
    content.context,
    content.attachments,
    attachments,
  );
  return yield* requestGuarded(WS_METHODS.sendLaterUpdate, {
    ...input,
    content: { ...content, attachments, ...(context === undefined ? {} : { context }) },
  });
});

const perMessage = {
  mode: "singleFlight",
  key: (target: {
    readonly environmentId: EnvironmentId;
    readonly input: { readonly messageId: MessageId };
  }) => JSON.stringify([target.environmentId, target.input.messageId]),
} as const;

export function createSendLaterEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  // Both upload attachments before their own request, so neither can be a plain RPC command;
  // without this guard every protected request is refused.
  const guarded = <A, E, R2>(
    effect: Effect.Effect<A, E, R2>,
    registry: AtomRegistry.AtomRegistry,
  ) =>
    effect.pipe(
      Effect.provideService(RpcPermissionGuard, {
        authorize: (environmentId, method, input) =>
          createCommandPermissions(runtime, method).authorize(registry, environmentId, input),
      }),
    );
  return {
    messages: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:send-later",
      tag: WS_METHODS.sendLaterSubscribe,
    }),
    schedule: createEnvironmentCommand(runtime, {
      label: "environment-data:send-later:schedule",
      execute: (input: ScheduleSendLaterInput, registry) =>
        guarded(scheduleSendLater(input), registry),
      concurrency: perMessage,
    }),
    update: createEnvironmentCommand(runtime, {
      label: "environment-data:send-later:update",
      execute: (input: UpdateSendLaterInput, registry) => guarded(updateSendLater(input), registry),
    }),
    sendNow: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:send-later:send-now",
      tag: WS_METHODS.sendLaterSendNow,
      concurrency: perMessage,
    }),
    cancel: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:send-later:cancel",
      tag: WS_METHODS.sendLaterCancel,
      concurrency: perMessage,
    }),
  };
}
