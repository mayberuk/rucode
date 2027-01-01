import { useAtomValue } from "@effect/atom-react";
import type { ReadyTriedMark } from "@t3tools/contracts/questionInbox";
import { T, Var } from "gt-react";

import { chiefStateAtom } from "./useChief";

export function TriedMark({ mark }: { readonly mark: ReadyTriedMark | undefined }) {
  // A linked computer sends its marks regardless: only Chief's server knows the switch.
  const off = useAtomValue(chiefStateAtom, ({ chief }) => chief?.profile.triedFirst === false);
  if (mark === undefined || off) return null;
  return (
    <span className="block text-xs font-normal text-muted-foreground wrap-anywhere">
      {"version" in mark ? (
        <T>
          Worked for an agent on <Var>{mark.version}</Var>
        </T>
      ) : (
        <T>
          No agent could try it:{" "}
          <Var>
            <bdi>{mark.notTried}</bdi>
          </Var>
        </T>
      )}
    </span>
  );
}
