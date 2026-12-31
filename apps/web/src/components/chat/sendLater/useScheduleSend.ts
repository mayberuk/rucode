import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import type { ScheduleSendLaterInput } from "@t3tools/client-runtime/state/send-later";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Atom from "effect/reactivity/Atom";
import { msg, useMessages } from "gt-react";

import { appAtomRegistry } from "../../../rpc/atomRegistry";
import { useAtomCommand } from "../../../state/use-atom-command";
import { sendLaterEnvironment } from "./sendLaterState";

const storingAtom = Atom.make<Readonly<Record<string, true>>>({}).pipe(Atom.keepAlive);

function setStoring(threadKey: string, storing: boolean) {
  const { [threadKey]: _, ...rest } = appAtomRegistry.get(storingAtom);
  appAtomRegistry.set(storingAtom, storing ? { ...rest, [threadKey]: true } : rest);
}

async function whileStoring(threadKey: string, work: () => Promise<string | null>) {
  setStoring(threadKey, true);
  try {
    return await work();
  } finally {
    setStoring(threadKey, false);
  }
}

/** Hands a composed message to the server. `store` resolves to why it was not kept, or null. */
export function useScheduleSend(environmentId: EnvironmentId, threadKey: string) {
  const m = useMessages();
  const schedule = useAtomCommand(sendLaterEnvironment.schedule, { reportFailure: false });
  const isStoring = useAtomValue(storingAtom)[threadKey] === true;
  const store = (compose: () => Promise<ScheduleSendLaterInput>) =>
    whileStoring(threadKey, async () => {
      const failed = m(msg("Could not schedule the message"));
      try {
        const result = await schedule({ environmentId, input: await compose() });
        if (result._tag === "Success") return null;
        return thrownErrorMessage(squashAtomCommandFailure(result), m) ?? failed;
      } catch (error) {
        return thrownErrorMessage(error, m) ?? failed;
      }
    });
  return { isStoring, store };
}
