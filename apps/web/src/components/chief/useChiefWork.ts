import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  chiefRow,
  notMoving,
  underWay,
  type WorkspaceWork,
} from "@t3tools/client-runtime/state/chief/view";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { Atom } from "effect/reactivity";

import { useNowMinute } from "../../hooks/useNowMinute";
import { environmentThreadShells } from "../../state/threads";

export function useChiefWork(
  workspaces: ReadonlyArray<WorkspaceWork>,
  row: Omit<Parameters<typeof chiefRow>[0], "underWay" | "now">,
) {
  const threadsByKey = useAtomValue(
    Atom.make((get) => {
      const threads = new Map<string, EnvironmentThreadShell>();
      for (const { environmentId, snapshot } of workspaces) {
        for (const { threadId } of snapshot?.threads ?? []) {
          const ref = scopeThreadRef(environmentId, threadId);
          const thread = get(environmentThreadShells.quietThreadShellAtom(ref));
          if (thread !== null) threads.set(scopedThreadKey(ref), thread);
        }
      }
      return threads;
    }),
  );
  const now = `${useNowMinute()}:00Z`;
  const input = { workspaces, threadsByKey, now };
  const moving = underWay(input);
  return {
    row: chiefRow({ ...row, underWay: moving, now }),
    underWay: moving,
    notMoving: notMoving(input),
  };
}
