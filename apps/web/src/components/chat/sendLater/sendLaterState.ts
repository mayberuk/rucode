import { useAtomValue } from "@effect/atom-react";
import { createSendLaterEnvironmentAtoms } from "@t3tools/client-runtime/state/send-later";
import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type ThreadId,
} from "@t3tools/contracts";

import { connectionAtomRuntime } from "../../../connection/runtime";
import { useEnvironmentSettings } from "../../../hooks/useSettings";
import { useEnvironmentQuery } from "../../../state/query";
import { environmentServerConfigsAtom } from "../../../state/server";
import { useEnvironmentScope } from "../../../state/session";

export const sendLaterEnvironment = createSendLaterEnvironmentAtoms(connectionAtomRuntime);

/** Waiting messages show wherever they can exist; only new ones need the setting. */
export function useSendLaterAccess(environmentId: EnvironmentId) {
  const supported =
    useAtomValue(environmentServerConfigsAtom).get(environmentId)?.environment.capabilities
      .sendLater === true;
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const enabled = useEnvironmentSettings(environmentId).sendLater;
  return { canList: supported && canOperate, canSchedule: supported && canOperate && enabled };
}

/** `messages` is null until the server has answered, or where there is nothing to ask. */
export function useSendLaterMessages(environmentId: EnvironmentId, threadId: ThreadId | null) {
  const { canList } = useSendLaterAccess(environmentId);
  const query = useEnvironmentQuery(
    canList && threadId !== null
      ? sendLaterEnvironment.messages({ environmentId, input: { threadId } })
      : null,
  );
  return query.data?.messages ?? null;
}
