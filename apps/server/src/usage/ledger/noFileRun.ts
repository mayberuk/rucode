import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { UsageTokenSplit } from "@t3tools/contracts/usageLedger";
import * as Context from "effect/Context";
import type * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

/** A model run RuCode started that leaves no transcript or session file to scan. */
export interface NoFileRun {
  readonly provider: "claude" | "codex";
  readonly providerInstanceId: ProviderInstanceId;
  readonly model: string;
  readonly tokens: UsageTokenSplit;
  readonly reportedCostUsd: number | null;
  readonly at: DateTime.Utc;
}

/**
 * Lives apart from the recorder layer, which imports UsageService and through it every built-in
 * driver; drivers and text generation importing the layer's module would close that cycle.
 * Without the layer nothing is recorded.
 */
export class UsageLedgerRecorder extends Context.Reference<{
  readonly recordNoFileRun: (run: NoFileRun) => Effect.Effect<void>;
}>("t3/usage/ledger/UsageLedgerRecorder", {
  defaultValue: () => ({ recordNoFileRun: () => Effect.void }),
}) {}
