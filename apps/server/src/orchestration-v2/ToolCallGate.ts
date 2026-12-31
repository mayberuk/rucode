import type { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

export class ToolCallGate extends Context.Reference<{
  readonly check: (input: {
    readonly threadId: ThreadId;
    readonly runId: RunId | null;
    readonly toolName: string;
    readonly toolInput: unknown;
    readonly fromHelper: boolean;
    readonly cwd?: string;
  }) => Effect.Effect<
    { readonly allow: true } | { readonly allow: false; readonly reason: string },
    unknown
  >;
  readonly gates: (threadId: ThreadId) => Effect.Effect<boolean, unknown>;
}>("t3/orchestration-v2/ToolCallGate", {
  defaultValue: () => defaultGate,
}) {}

export const defaultGate = {
  check: () => Effect.succeed({ allow: true } as const),
  gates: () => Effect.succeed(false),
};
