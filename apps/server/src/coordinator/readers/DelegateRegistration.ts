import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { DelegateRegistration } from "@t3tools/contracts/coordinator";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import { ProcessRunner } from "../../processRunner.ts";
import { oneLine, type Measured } from "./MachineView.ts";

const BUDGET_SECONDS = 600;
const REASON_MAX = 500;

/** The `thread` and `reason` of every entry, or null when the output is not a delegate list. */
function parseDelegates(stdout: string) {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed)) return null;
  const delegates: Array<{ thread: string; reason: string }> = [];
  for (const entry of parsed) {
    if (typeof entry !== "object" || entry === null) return null;
    const { thread, reason } = entry as Record<string, unknown>;
    if (typeof thread !== "string" || (reason !== undefined && typeof reason !== "string")) {
      return null;
    }
    delegates.push({ thread, reason: reason ?? "" });
  }
  return delegates;
}

/**
 * Whether dp lets this thread answer needs-a-person decisions. Reads dp's user-level config and
 * never writes it: registering a delegate is the person's step.
 */
export const readDelegateRegistration = Effect.fn("DelegateRegistration.read")(function* (
  coordinatorThreadId: ThreadId | null,
) {
  const observedAt = DateTime.formatIso(DateTime.makeUnsafe(yield* Clock.currentTimeMillis));
  const fact = (
    value: DelegateRegistration | null,
    failure?: string,
  ): Measured<DelegateRegistration> => ({
    value,
    source: "dispatch-cli",
    observedAt,
    budgetSeconds: BUDGET_SECONDS,
    sources:
      failure !== undefined
        ? [
            {
              source: "dispatch-cli",
              state: "failed",
              lastHeardAt: null,
              budgetSeconds: BUDGET_SECONDS,
              detail: oneLine(failure),
            },
          ]
        : value?.state === "no-coordinator"
          ? []
          : [
              {
                source: "dispatch-cli",
                state: "live",
                lastHeardAt: observedAt,
                budgetSeconds: BUDGET_SECONDS,
              },
            ],
  });

  if (coordinatorThreadId === null) {
    return fact({ state: "no-coordinator", threadId: null, reason: null });
  }
  const runner = yield* ProcessRunner;
  const home = yield* HostProcess.HomeDirectory;
  const output = yield* runner
    .run({
      command: "dp",
      args: ["config", "get", "decisionDelegates"],
      cwd: home,
      timeout: "15 seconds",
      maxOutputBytes: 256 * 1024,
    })
    .pipe(Effect.result);
  if (output._tag === "Failure") return fact(null, output.failure.message);
  if (output.success.timedOut) return fact(null, "dp config get timed out");
  if (output.success.code !== 0) {
    return fact(null, `dp config get exited with code ${output.success.code ?? "none"}`);
  }
  const delegates = parseDelegates(output.success.stdout);
  if (delegates === null) return fact(null, "dp config get did not print a delegate list");
  const entry = delegates.find((delegate) => delegate.thread === coordinatorThreadId);
  return entry === undefined
    ? fact({ state: "not-registered", threadId: coordinatorThreadId, reason: null })
    : fact({
        state: "registered",
        threadId: coordinatorThreadId,
        reason: entry.reason === "" ? null : entry.reason.slice(0, REASON_MAX),
      });
});
