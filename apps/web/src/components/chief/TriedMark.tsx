import type { ReadyTriedMark } from "@t3tools/contracts/questionInbox";
import { T, Var } from "gt-react";

export function TriedMark({ mark }: { readonly mark: ReadyTriedMark | undefined }) {
  if (mark === undefined) return null;
  return (
    <span className="block text-xs font-normal text-muted-foreground wrap-anywhere">
      {"version" in mark ? (
        <T>
          Tried on <Var>{mark.version}</Var>
        </T>
      ) : (
        <T>
          Not tried:{" "}
          <Var>
            <bdi>{mark.notTried}</bdi>
          </Var>
        </T>
      )}
    </span>
  );
}
