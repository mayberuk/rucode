import type {
  GlanceAccountRow,
  GlanceAccountState,
  GlanceForecast,
  GlancePool,
  GlanceWindow,
} from "@t3tools/client-runtime/state/account-glance";
import type { AccountProvider } from "@t3tools/contracts/accounts";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { formatDuration } from "@t3tools/shared/usageLimitsCopy";
import * as DateTime from "effect/DateTime";
import { msg, part, plural } from "gt-i18n";

import { m, type MessageResolver } from "../../i18n/messages.ts";

const DAY_MS = 86_400_000;

export interface GlanceClock {
  readonly now: DateTime.Utc;
  readonly locale: string | undefined;
  /** The device's zone when undefined. */
  readonly timeZone?: string | undefined;
  /** The locale's own clock when undefined. */
  readonly hour12?: boolean | undefined;
}

export type GlanceTone = "neutral" | "muted" | "warning";

export interface GlanceText {
  readonly text: string;
  readonly tone: GlanceTone;
}

const millis = (at: DateTime.Utc) => DateTime.toEpochMillis(at);

function dayKey(at: number, clock: GlanceClock): string {
  return new Intl.DateTimeFormat("en-CA", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    timeZone: clock.timeZone,
  }).format(at);
}

const isToday = (at: DateTime.Utc, clock: GlanceClock) =>
  dayKey(millis(at), clock) === dayKey(millis(clock.now), clock);

// A weekday names a day only within the coming week; past that it could mean two days.
const dayOptions = (at: DateTime.Utc, clock: GlanceClock): Intl.DateTimeFormatOptions =>
  Math.abs(Date.parse(dayKey(millis(at), clock)) - Date.parse(dayKey(millis(clock.now), clock))) <
  7 * DAY_MS
    ? { weekday: "short" }
    : { month: "short", day: "numeric" };

export function clockText(at: DateTime.Utc, clock: GlanceClock): string {
  return new Intl.DateTimeFormat(clock.locale, {
    hour: "2-digit",
    minute: "2-digit",
    hour12: clock.hour12,
    timeZone: clock.timeZone,
  }).format(millis(at));
}

/** "15:40" today, "Fri 09:00" on another day. */
function dayClockText(at: DateTime.Utc, clock: GlanceClock): string {
  if (isToday(at, clock)) return clockText(at, clock);
  return new Intl.DateTimeFormat(clock.locale, {
    ...dayOptions(at, clock),
    hour: "2-digit",
    minute: "2-digit",
    hour12: clock.hour12,
    timeZone: clock.timeZone,
  }).format(millis(at));
}

/** "15:40" today, "Fri" on another day. */
function dayText(at: DateTime.Utc, clock: GlanceClock): string {
  if (isToday(at, clock)) return clockText(at, clock);
  return new Intl.DateTimeFormat(clock.locale, {
    ...dayOptions(at, clock),
    timeZone: clock.timeZone,
  }).format(millis(at));
}

function whenText(at: DateTime.Utc, clock: GlanceClock, resolve: MessageResolver): string {
  if (dayKey(millis(at), clock) === dayKey(millis(clock.now) - DAY_MS, clock)) {
    return resolve(msg({ context: "when a usage reading was taken" })`yesterday`);
  }
  return dayText(at, clock);
}

const PROVIDER_NAME: Record<AccountProvider, string> = { claudeAgent: "Claude", codex: "Codex" };

export function poolTitle(pool: GlancePool, resolve: MessageResolver = m): string {
  if (pool.name !== null) return pool.name;
  const provider = PROVIDER_NAME[pool.defaultName.provider];
  const { ordinal } = pool.defaultName;
  if (pool.defaultName.scope === "work") {
    return ordinal === 1
      ? resolve(msg`Work ${{ provider }}`)
      : resolve(msg`Work ${{ provider }} ${{ ordinal }}`);
  }
  return ordinal === 1
    ? resolve(msg`Personal ${{ provider }}`)
    : resolve(msg`Personal ${{ provider }} ${{ ordinal }}`);
}

export function accountLabel(
  row: Pick<GlanceAccountRow, "label" | "defaultLabel">,
  resolve: MessageResolver = m,
): string {
  if (row.label !== null) return row.label;
  const { scope, ordinal } = row.defaultLabel;
  if (scope === "work") {
    return ordinal === 1
      ? resolve(msg({ context: "default name of a work account" })`Work`)
      : resolve(msg({ context: "default name of a work account" })`Work ${{ ordinal }}`);
  }
  return ordinal === 1
    ? resolve(msg({ context: "default name of a personal account" })`Personal`)
    : resolve(msg({ context: "default name of a personal account" })`Personal ${{ ordinal }}`);
}

/** Plan ids in words, as the provider names them: "max_20x" reads "Max 20x". */
export function planName(provider: AccountProvider, plan: string | null): string | null {
  const words = (plan ?? "")
    .split(/[_\s-]+/)
    .filter((word) => word !== "")
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1));
  if (words.length === 0) return null;
  return provider === "codex" ? `ChatGPT ${words.join(" ")}` : words.join(" ");
}

export function accountStateText(
  state: GlanceAccountState,
  clock: GlanceClock,
  machineLabel: (environmentId: EnvironmentId) => string,
  resolve: MessageResolver = m,
): GlanceText | null {
  switch (state._tag) {
    case "inUse":
      return {
        tone: "neutral",
        text: resolve(
          msg`In use · ${plural(
            { count: state.agents },
            {
              one: part`${{ count: state.agents }} agent`,
              other: part`${{ count: state.agents }} agents`,
            },
          )}`,
        ),
      };
    case "next":
      return {
        tone: "muted",
        text: resolve(msg({ context: "the account automatic switching moves to next" })`Next`),
      };
    case "limited":
      return {
        tone: "warning",
        text: resolve(msg`Limited until ${{ time: dayClockText(state.until, clock) }}`),
      };
    case "idle":
      return null;
    case "attention": {
      const { item } = state;
      switch (item.kind) {
        case "mismatch":
          return {
            tone: "warning",
            text: resolve(
              msg`Different account on ${{ machine: machineLabel(item.environmentId) }}`,
            ),
          };
        case "expired":
          return { tone: "warning", text: resolve(msg("Sign-in expired")) };
        case "signedOut":
          return {
            tone: "warning",
            text: resolve(msg({ context: "state of a provider account" })`Signed out`),
          };
        case "expiring":
          return {
            tone: "warning",
            text:
              item.at === null
                ? resolve(msg("Sign-in expires soon"))
                : resolve(msg`Sign-in expires ${{ day: dayText(item.at, clock) }}`),
          };
        case "unknown":
          return { tone: "warning", text: resolve(msg("Sign-in not checked")) };
      }
    }
  }
}

export function forecastText(
  forecast: GlanceForecast,
  pool: Pick<GlancePool, "rows">,
  clock: GlanceClock,
  resolve: MessageResolver = m,
): GlanceText | null {
  switch (forecast._tag) {
    case "handsOff": {
      const destination = pool.rows.find((row) => row.accountKey === forecast.toAccountKey);
      const account = destination
        ? accountLabel(destination, resolve)
        : resolve(msg({ context: "an account no longer registered" })`another account`);
      const time = forecast.at === null ? null : dayClockText(forecast.at, clock);
      const refill = forecast.refillsAt === null ? null : dayClockText(forecast.refillsAt, clock);
      const text =
        time !== null && refill !== null
          ? resolve(msg`Hands off to ${{ account }} ~${{ time }} · refills ${{ refill }}`)
          : time !== null
            ? resolve(msg`Hands off to ${{ account }} ~${{ time }}`)
            : refill !== null
              ? resolve(msg`Hands off to ${{ account }} · refills ${{ refill }}`)
              : resolve(msg`Hands off to ${{ account }}`);
      return { tone: "neutral", text };
    }
    case "runsOut": {
      const time = dayClockText(forecast.at, clock);
      return {
        tone: "warning",
        text:
          forecast.gapUntil === null
            ? resolve(msg`Runs out ~${{ time }}`)
            : resolve(
                msg`Runs out ~${{ time }} · gap until ${{ until: dayClockText(forecast.gapUntil, clock) }}`,
              ),
      };
    }
    case "lastsPastReset":
      return { tone: "muted", text: resolve(msg("Lasts past reset")) };
    case "unusedAtReset":
      return {
        tone: "muted",
        text: resolve(msg`≈${{ percent: forecast.percent }}% unused at reset`),
      };
    case "lastReading":
      return {
        tone: "muted",
        text: resolve(
          msg`Last reading ${{ percent: forecast.leftPercent }}% left · ${{ when: whenText(forecast.at, clock, resolve) }}`,
        ),
      };
    case "none":
      return null;
  }
}

export function poolSentence(
  pool: Pick<GlancePool, "coverage">,
  clock: GlanceClock,
  resolve: MessageResolver = m,
): GlanceText | null {
  const { coverage } = pool;
  if (coverage === null) return null;
  if (coverage.gap !== null) {
    const { start, end } = coverage.gap;
    return {
      tone: "warning",
      text: resolve(
        msg`Gap ${{ start: dayClockText(start, clock) }}–${{ end: dayClockText(end, clock) }} · ${{
          duration: formatDuration(millis(end) - millis(start), resolve),
        }}`,
      ),
    };
  }
  if (coverage.coveredUntil === null) return null;
  return {
    tone: "muted",
    text: resolve(msg`Covered until ${{ when: dayClockText(coverage.coveredUntil, clock) }}`),
  };
}

export interface MeterText {
  readonly name: string;
  readonly left: string;
  /** When the window resets, or when a stale window was last read. */
  readonly when: string | null;
}

export function meterText(
  window: GlanceWindow,
  observedAt: DateTime.Utc | null,
  clock: GlanceClock,
  resolve: MessageResolver = m,
): MeterText {
  const weekly = window.kind === "weekly";
  return {
    name: weekly
      ? resolve(msg({ context: "short label for a weekly usage limit" })`Week`)
      : resolve(msg({ context: "short label for a five-hour usage limit" })`5h`),
    left: resolve(msg`${{ remaining: window.leftPercent }}% left`),
    when:
      window.stale && observedAt !== null
        ? resolve(msg`As of ${{ time: dayClockText(observedAt, clock) }}`)
        : window.resetsAt === null
          ? null
          : weekly
            ? dayText(window.resetsAt, clock)
            : dayClockText(window.resetsAt, clock),
  };
}

export function machineNotReportingText(label: string, resolve: MessageResolver = m): string {
  return resolve(msg`${{ machine: label }} isn't reporting`);
}

export function partialUsageText(
  answered: number,
  total: number,
  resolve: MessageResolver = m,
): string {
  return resolve(msg`Usage from ${{ answered }} of ${{ total }} machines`);
}

/**
 * What a press on the mixed Automatic switching row writes: on first, then the opposite of the last
 * pick, so a pick that some machines dropped can be undone.
 */
export function mixedAutomaticPress(lastPick: boolean | null): boolean {
  return lastPick !== true;
}

export function mixedAutomaticText(lastPick: boolean | null, resolve: MessageResolver = m): string {
  return mixedAutomaticPress(lastPick)
    ? resolve(msg("Mixed · Set on"))
    : resolve(msg("Mixed · Set off"));
}
