import type { PoolCandidate } from "@t3tools/shared/accountPools";
import type * as DateTime from "effect/DateTime";
import { mSource, msg, type M } from "gt-i18n";

import type { AccountPoolMachine } from "./accountPools.ts";

/** One account's limit in words: the same sentence on every screen that shows it. */
export function accountLimitText(
  { limit, backAt }: Pick<PoolCandidate, "limit" | "backAt">,
  time: (at: DateTime.Utc) => string,
  resolve: M = mSource,
): string {
  if (limit === null) return resolve(msg("No reading yet"));
  const percent = Math.round(limit.leftPercent);
  const back = backAt === null ? null : time(backAt);
  switch (limit.state) {
    case "open":
      switch (limit.kind) {
        case "session":
          return resolve(msg`5 hours: ${{ percent }}% left`);
        case "weekly":
          return resolve(msg`Week: ${{ percent }}% left`);
        case "monthly":
          return resolve(msg`Month: ${{ percent }}% left`);
        default:
          return resolve(msg`${{ percent }}% left`);
      }
    case "kept":
      switch (limit.kind) {
        case "session":
          return back === null
            ? resolve(msg`The pool keeps the last ${{ percent }}% of the 5 hours`)
            : resolve(
                msg`The pool keeps the last ${{ percent }}% of the 5 hours, back ${{ time: back }}`,
              );
        case "weekly":
          return back === null
            ? resolve(msg`The pool keeps the last ${{ percent }}% of the week`)
            : resolve(
                msg`The pool keeps the last ${{ percent }}% of the week, back ${{ time: back }}`,
              );
        default:
          return back === null
            ? resolve(msg`The pool keeps the last ${{ percent }}%`)
            : resolve(msg`The pool keeps the last ${{ percent }}%, back ${{ time: back }}`);
      }
    case "reached":
      switch (limit.kind) {
        case "session":
          return back === null
            ? resolve(msg("5-hour limit reached"))
            : resolve(msg`5-hour limit reached, back ${{ time: back }}`);
        case "weekly":
          return back === null
            ? resolve(msg("Weekly limit reached"))
            : resolve(msg`Weekly limit reached, back ${{ time: back }}`);
        case "monthly":
          return back === null
            ? resolve(msg("Monthly limit reached"))
            : resolve(msg`Monthly limit reached, back ${{ time: back }}`);
        default:
          return back === null
            ? resolve(msg("Limit reached"))
            : resolve(msg`Limit reached, back ${{ time: back }}`);
      }
  }
}

/** Why a machine's pools cannot be shown or changed now; null when they can be shown. */
export function poolMachineText(
  { snapshot }: Pick<AccountPoolMachine, "snapshot">,
  resolve: M = mSource,
): string | null {
  switch (typeof snapshot === "string" ? snapshot : snapshot.state) {
    case "offline":
      return resolve(msg("Offline"));
    case "loading":
      return resolve(msg("Loading…"));
    case "failed":
      return resolve(msg("Could not load"));
    case "olderVersion":
    case "incompatible":
      return resolve(msg("Needs an update"));
    case "converting":
      return resolve(msg("Moving into pools…"));
    case "undone":
    case "notConverted":
      return resolve(msg("Not in pools"));
    case "ready":
    case "readOnly":
      return null;
  }
}
