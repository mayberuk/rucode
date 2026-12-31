import type { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { UploadChatAttachment } from "@t3tools/contracts/chatAttachment";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type { SendLaterScheduleInput, SendLaterUpdateInput } from "@t3tools/contracts/sendLater";
import { remapComposerContextAttachments } from "@t3tools/shared/composerContextReferences";
import * as Effect from "effect/Effect";
import type * as Atom from "effect/reactivity/Atom";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { persistAttachments, resendAfterSocketLoss } from "../operations/commands.ts";
import { requestGuarded } from "../rpc/client.ts";
import {
  createEnvironmentCommand,
  createEnvironmentRpcCommand,
  createEnvironmentRpcSubscriptionAtomFamily,
  withCommandPermissions,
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
  // The server keeps one message per id, so asking again after a lost answer is safe.
  return yield* resendAfterSocketLoss(
    requestGuarded(WS_METHODS.sendLaterSchedule, {
      ...input,
      attachments,
      ...(context === undefined ? {} : { context }),
    }),
  );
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
  return {
    messages: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:send-later",
      tag: WS_METHODS.sendLaterSubscribe,
    }),
    schedule: createEnvironmentCommand(runtime, {
      label: "environment-data:send-later:schedule",
      execute: (input: ScheduleSendLaterInput, registry) =>
        scheduleSendLater(input).pipe(withCommandPermissions(runtime, registry)),
      concurrency: perMessage,
    }),
    update: createEnvironmentCommand(runtime, {
      label: "environment-data:send-later:update",
      execute: (input: UpdateSendLaterInput, registry) =>
        updateSendLater(input).pipe(withCommandPermissions(runtime, registry)),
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
