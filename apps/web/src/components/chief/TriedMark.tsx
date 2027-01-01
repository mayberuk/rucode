import type { ReadyTriedMark } from "@t3tools/contracts/questionInbox";
import { useGT } from "gt-react";

export function TriedMark({ mark }: { readonly mark: ReadyTriedMark | undefined }) {
  const gt = useGT();
  if (mark === undefined) return null;
  return (
    <span className="block text-xs font-normal text-muted-foreground wrap-anywhere">
      {"version" in mark
        ? gt`Tried on ${{ version: mark.version }}`
        : gt`Not tried: ${{ reason: mark.notTried }}`}
    </span>
  );
}
