import type {
  EnvironmentId,
  ProviderInteractionMode,
  RuntimeMode,
  ThreadId,
} from "@t3tools/contracts";
import type { M } from "gt-i18n";

import { errorDisplayMessage } from "../errors/index.ts";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "./runtime.ts";

/** The modes a send into an existing thread runs with. A send keeps Plan mode. */
export function sendModes(
  thread: {
    readonly runtimeMode: RuntimeMode;
    readonly interactionMode: ProviderInteractionMode;
  },
  picked: { readonly runtimeMode?: RuntimeMode | undefined },
) {
  return {
    runtimeMode: picked.runtimeMode ?? thread.runtimeMode,
    interactionMode: thread.interactionMode,
  };
}

/** Turns a thread's Plan mode off. `onError` gets the failure's text, if it has any. */
export async function leavePlanMode<E>(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly setInteractionMode: (request: {
    readonly environmentId: EnvironmentId;
    readonly input: { readonly threadId: ThreadId; readonly interactionMode: "default" };
  }) => Promise<AtomCommandResult<unknown, E>>;
  readonly resolve: M;
  readonly onError: (detail: string | null) => void;
}) {
  const result = await input.setInteractionMode({
    environmentId: input.environmentId,
    input: { threadId: input.threadId, interactionMode: "default" },
  });
  if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
    input.onError(errorDisplayMessage(squashAtomCommandFailure(result), input.resolve));
  }
}
