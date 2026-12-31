import type { AccountKey } from "@t3tools/contracts/accounts";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { AccountFleet } from "@t3tools/shared/accountRegistry";
import {
  initialAccountSignInStep,
  reduceAccountSignIn,
  type AccountSignInEvent,
  type AccountSignInMode,
  type AccountSignInStep,
} from "./accountSignInFlow.ts";

interface Progress {
  readonly finished: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly accountKey: AccountKey;
  }>;
  readonly skipped: ReadonlyArray<EnvironmentId>;
}

type Sequence = Progress &
  (
    | { readonly _tag: "done" }
    | ({
        readonly mode: AccountSignInMode;
        readonly remaining: ReadonlyArray<AccountSignInMode>;
      } & (
        | {
            readonly _tag: "running";
            readonly step: Exclude<AccountSignInStep, { _tag: "done" | "failed" }>;
          }
        | {
            readonly _tag: "failed";
            readonly step: Extract<AccountSignInStep, { _tag: "failed" }>;
            readonly actions: readonly ["retry", "skip"];
          }
      ))
  );

function start(
  [mode, ...remaining]: ReadonlyArray<AccountSignInMode>,
  progress: Progress,
): Sequence {
  if (!mode) return { ...progress, _tag: "done" };
  const step = initialAccountSignInStep(mode);
  if (step._tag !== "preparing" && step._tag !== "signingIn") throw new Error(step._tag);
  return { ...progress, _tag: "running", mode, remaining, step };
}

export function nextSignInStep(
  input:
    | { readonly machines: ReadonlyArray<AccountSignInMode> }
    | {
        readonly sequence: Sequence;
        readonly environmentId: EnvironmentId;
        readonly event: AccountSignInEvent | { readonly _tag: "skip" };
        readonly fleet: AccountFleet;
      },
): Sequence {
  if ("machines" in input) return start(input.machines, { finished: [], skipped: [] });
  const { sequence, environmentId, event, fleet } = input;
  if (sequence._tag === "done" || sequence.mode.environmentId !== environmentId) return sequence;
  const { finished, skipped, mode, remaining, step } = sequence;
  if (event._tag === "skip") {
    return step._tag === "failed" || step._tag === "mismatch"
      ? start(remaining, { finished, skipped: [...skipped, environmentId] })
      : sequence;
  }
  if (step._tag === "failed" && event._tag !== "retry") return sequence;
  const next =
    step._tag === "failed" && !step.retryable
      ? step.instanceId === null ||
        (mode._tag === "add" && (step.reason === "unknownInstance" || step.reason === "notPending"))
        ? initialAccountSignInStep(mode)
        : { _tag: "signingIn" as const, instanceId: step.instanceId }
      : reduceAccountSignIn(mode, step, event, fleet);
  if (next._tag === "done") {
    const accountKey = next.entry?.key ?? (mode._tag === "again" ? mode.accountKey : null);
    if (accountKey === null) return sequence;
    return start(remaining, { finished: [...finished, { environmentId, accountKey }], skipped });
  }
  const progress = { mode, remaining, finished, skipped };
  return next._tag === "failed"
    ? { ...progress, _tag: "failed", step: next, actions: ["retry", "skip"] }
    : { ...progress, _tag: "running", step: next };
}
