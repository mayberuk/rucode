import {
  type EnvironmentId,
  type MessageId,
  type SendLaterScheduleInput,
  type UploadChatAttachment,
  WS_METHODS,
} from "@t3tools/contracts";
import { remapComposerContextAttachments } from "@t3tools/shared/composerContextReferences";
import * as Effect from "effect/Effect";
import type { Atom } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { persistAttachments } from "../operations/commands.ts";
import { requestGuarded } from "../rpc/client.ts";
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
      execute: scheduleSendLater,
      concurrency: perMessage,
    }),
    update: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:send-later:update",
      tag: WS_METHODS.sendLaterUpdate,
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
