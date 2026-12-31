import type {
  accountConfirmDefaults,
  GlancePool,
} from "@t3tools/client-runtime/state/account-glance";
import type {
  AccountIdentity,
  AccountProvider,
  AccountRegistryEntry,
  AccountScope,
} from "@t3tools/contracts/accounts";
import { derivedPoolKey } from "@t3tools/shared/accountRegistry";
import { msg, mSource } from "gt-react-native";

import type { MessageResolver } from "../../i18n/messages";
import { accountLabel, planName, poolTitle } from "../usage/accountGlanceCopy";

type AccountConfirmDefaults = ReturnType<typeof accountConfirmDefaults>;

const PROVIDER_NAME: Record<AccountProvider, string> = { claudeAgent: "Claude", codex: "Codex" };

export function providerName(provider: AccountProvider): string {
  return PROVIDER_NAME[provider];
}

export function signInTitle(
  provider: AccountProvider,
  machine: string,
  resolve: MessageResolver = mSource,
): string {
  return resolve(msg`Sign in to ${{ provider: PROVIDER_NAME[provider] }} on ${{ machine }}`);
}

export function signInFooter(machine: string, resolve: MessageResolver = mSource): string {
  return resolve(
    msg`The sign-in runs on ${{ machine }}. RuCode hands the code or address to the CLI; it never sees your password.`,
  );
}

export function callbackLine(machine: string, resolve: MessageResolver = mSource): string {
  return resolve(msg`Callback link · finishing sign-in on ${{ machine }}`);
}

export function startingLine(machine: string, resolve: MessageResolver = mSource): string {
  return resolve(msg`Starting sign-in on ${{ machine }}…`);
}

export function finishingLine(machine: string, resolve: MessageResolver = mSource): string {
  return resolve(msg`Finishing sign-in on ${{ machine }}…`);
}

export function readingBackLine(machine: string, resolve: MessageResolver = mSource): string {
  return resolve(msg`Reading the account on ${{ machine }}…`);
}

/** "Claude · Max 20x · Personal accounts", never the organization's name. */
export function identityLine(
  identity: Pick<AccountIdentity, "provider" | "plan">,
  scope: AccountScope,
  resolve: MessageResolver = mSource,
): string {
  return [
    PROVIDER_NAME[identity.provider],
    planName(identity.provider, identity.plan),
    scope === "work"
      ? resolve(msg({ context: "the organization a work account belongs to" })`Work org`)
      : resolve(msg("Personal accounts")),
  ]
    .filter((part) => part !== null)
    .join(" · ");
}

export function defaultLabelText(
  defaults: Pick<AccountConfirmDefaults, "label" | "scope" | "labelOrdinal">,
  resolve: MessageResolver = mSource,
): string {
  return accountLabel(
    {
      label: defaults.label,
      defaultLabel: { scope: defaults.scope, ordinal: defaults.labelOrdinal },
    },
    resolve,
  );
}

/**
 * The label to register: the typed text, or the registered label when the field still reads the
 * default, so an unnamed account keeps a name that follows the language on screen.
 */
export function chosenLabel(
  typed: string | null,
  defaults: Pick<AccountConfirmDefaults, "label" | "scope" | "labelOrdinal">,
  resolve: MessageResolver = mSource,
): string | null {
  const text = typed?.trim() ?? "";
  if (text === "" || text === defaultLabelText(defaults, resolve)) return defaults.label;
  return text;
}

function defaultPoolName(
  scope: AccountScope,
  provider: AccountProvider,
  ordinal: number,
  resolve: MessageResolver,
): string {
  const name = PROVIDER_NAME[provider];
  if (scope === "work") {
    return ordinal === 1
      ? resolve(msg`Work ${{ provider: name }}`)
      : resolve(msg`Work ${{ provider: name }} ${{ ordinal }}`);
  }
  return ordinal === 1
    ? resolve(msg`Personal ${{ provider: name }}`)
    : resolve(msg`Personal ${{ provider: name }} ${{ ordinal }}`);
}

/**
 * The pool an added account landed in. Until the fleet streams it back, a pool not yet known is
 * named as the next one of its kind.
 */
export function addedPoolName(
  entry: Pick<
    AccountRegistryEntry,
    "key" | "scope" | "provider" | "planKind" | "organizationId" | "poolOverride"
  >,
  pools: ReadonlyArray<GlancePool>,
  resolve: MessageResolver = mSource,
): string {
  const poolKey = entry.poolOverride ?? derivedPoolKey(entry);
  const pool =
    pools.find((candidate) => candidate.rows.some((row) => row.accountKey === entry.key)) ??
    pools.find((candidate) => candidate.key === poolKey);
  if (pool) return poolTitle(pool, resolve);
  const ordinal =
    pools.filter(
      (candidate) => candidate.scope === entry.scope && candidate.provider === entry.provider,
    ).length + 1;
  return defaultPoolName(entry.scope, entry.provider, ordinal, resolve);
}

/** "Main · Max 20x added to Personal Claude". */
export function addedText(
  account: string,
  plan: string | null,
  pool: string,
  resolve: MessageResolver = mSource,
): string {
  const named = plan === null ? account : `${account} · ${plan}`;
  return resolve(msg`${{ account: named }} added to ${{ pool }}`);
}

export function signedInAgainText(resolve: MessageResolver = mSource): string {
  return resolve(msg("Signed in again"));
}

export function boundaryRefusal(
  scope: AccountScope,
  machine: string,
  resolve: MessageResolver = mSource,
): string {
  return scope === "personal"
    ? resolve(
        msg`${{ machine }} only takes work accounts, so this personal account isn't added there.`,
      )
    : resolve(
        msg`${{ machine }} only takes personal accounts, so this work account isn't added there.`,
      );
}

export function boundaryRisk(scope: AccountScope, resolve: MessageResolver = mSource): string {
  return scope === "personal"
    ? resolve(
        msg(
          "Its login would sit on a work machine, where your employer may be able to read it. Work threads still never use it.",
        ),
      )
    : resolve(
        msg(
          "Its login would sit on a personal machine, outside your employer's control. Personal threads still never use it.",
        ),
      );
}

export function mismatchText(machine: string, resolve: MessageResolver = mSource): string {
  return resolve(msg`A different account signed in on ${{ machine }}.`);
}

export function outcomeUnknownText(machine: string, resolve: MessageResolver = mSource): string {
  return resolve(
    msg`The connection to ${{ machine }} dropped before it answered. Checking again once it reconnects.`,
  );
}

export function notAddedText(machine: string, resolve: MessageResolver = mSource): string {
  return resolve(msg`${{ machine }} didn't add the account.`);
}

export function connectionDroppedText(machine: string, resolve: MessageResolver = mSource): string {
  return resolve(msg`The connection to ${{ machine }} dropped. Try again once it's back.`);
}

export function signInFailedText(resolve: MessageResolver = mSource): string {
  return resolve(msg("The sign-in did not finish."));
}
