import type {
  accountConfirmDefaults,
  GlancePool,
} from "@t3tools/client-runtime/state/account-glance";
import type {
  AccountSignInMode,
  AccountSignInStep,
} from "@t3tools/client-runtime/state/account-sign-in-flow";
import type {
  AccountIdentity,
  AccountProvider,
  AccountRegistryEntry,
  AccountScope,
} from "@t3tools/contracts/accounts";
import type { ProviderAuthInteraction, ProviderAuthState } from "@t3tools/contracts/providerSetup";
import {
  derivedPoolKey,
  suggestAccountLabelOrdinal,
  type AccountFleet,
} from "@t3tools/shared/accountRegistry";
import { msg } from "gt-i18n";

import { m, type MessageResolver } from "../../i18n/messages.ts";
import { accountLabel, planName, poolTitle } from "../usage/accountGlanceCopy.ts";

type AccountConfirmDefaults = ReturnType<typeof accountConfirmDefaults>;

const PROVIDER_NAME: Record<AccountProvider, string> = { claudeAgent: "Claude", codex: "Codex" };

export function providerName(provider: AccountProvider): string {
  return PROVIDER_NAME[provider];
}

export function signInTitle(
  provider: AccountProvider,
  machine: string,
  resolve: MessageResolver = m,
): string {
  return resolve(msg`Sign in to ${{ provider: PROVIDER_NAME[provider] }} on ${{ machine }}`);
}

export function signInFooter(machine: string, resolve: MessageResolver = m): string {
  return resolve(
    msg`The sign-in runs on ${{ machine }}. RuCode hands the code or address to the CLI; it never sees your password.`,
  );
}

export function callbackLine(machine: string, resolve: MessageResolver = m): string {
  return resolve(msg`Callback link · finishing sign-in on ${{ machine }}`);
}

export function startingLine(machine: string, resolve: MessageResolver = m): string {
  return resolve(msg`Starting sign-in on ${{ machine }}…`);
}

export function finishingLine(machine: string, resolve: MessageResolver = m): string {
  return resolve(msg`Finishing sign-in on ${{ machine }}…`);
}

export function readingBackLine(machine: string, resolve: MessageResolver = m): string {
  return resolve(msg`Reading the account on ${{ machine }}…`);
}

/** "Claude · Max 20x · Personal accounts", never the organization's name. */
export function identityLine(
  identity: Pick<AccountIdentity, "provider" | "plan">,
  scope: AccountScope,
  resolve: MessageResolver = m,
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
  resolve: MessageResolver = m,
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
  resolve: MessageResolver = m,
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
  resolve: MessageResolver = m,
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
  resolve: MessageResolver = m,
): string {
  const named = plan === null ? account : `${account} · ${plan}`;
  return resolve(msg`${{ account: named }} added to ${{ pool }}`);
}

export function signedInAgainText(resolve: MessageResolver = m): string {
  return resolve(msg("Signed in again"));
}

export function boundaryRefusal(
  scope: AccountScope,
  machine: string,
  resolve: MessageResolver = m,
): string {
  return scope === "personal"
    ? resolve(
        msg`${{ machine }} only takes work accounts, so this personal account isn't added there.`,
      )
    : resolve(
        msg`${{ machine }} only takes personal accounts, so this work account isn't added there.`,
      );
}

export function boundaryRisk(scope: AccountScope, resolve: MessageResolver = m): string {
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

export function mismatchText(machine: string, resolve: MessageResolver = m): string {
  return resolve(msg`A different account signed in on ${{ machine }}.`);
}

export function outcomeUnknownText(machine: string, resolve: MessageResolver = m): string {
  return resolve(
    msg`The connection to ${{ machine }} dropped before it answered. Checking again once it reconnects.`,
  );
}

export function notAddedText(machine: string, resolve: MessageResolver = m): string {
  return resolve(msg`${{ machine }} didn't add the account.`);
}

export function connectionDroppedText(machine: string, resolve: MessageResolver = m): string {
  return resolve(msg`The connection to ${{ machine }} dropped. Try again once it's back.`);
}

export function signInFailedText(resolve: MessageResolver = m): string {
  return resolve(msg("The sign-in did not finish."));
}

type SignInInteraction<Type extends ProviderAuthInteraction["type"]> = Extract<
  ProviderAuthInteraction,
  { readonly type: Type }
>;

export type SignInView =
  | { readonly _tag: "status"; readonly line: string }
  | {
      readonly _tag: "deviceCode";
      readonly interaction: SignInInteraction<"deviceCode">;
      readonly linkLabel: string;
    }
  | {
      readonly _tag: "browser";
      readonly interaction: SignInInteraction<"browser">;
      readonly openLabel: string;
      /** Whether the sheet offers the field for the pasted code or address. */
      readonly paste: boolean;
    }
  | { readonly _tag: "confirm" | "mismatch" | "failed" | "done" };

function linkLabel(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.host}${parsed.pathname.replace(/\/$/, "")}`;
  } catch {
    return url;
  }
}

/** What the sheet shows for a flow step and the machine's live state of this sheet's own flow. */
export function signInView(
  input: {
    readonly step: AccountSignInStep;
    readonly flow: Pick<ProviderAuthState, "phase" | "interaction"> | null;
    readonly provider: AccountProvider;
    readonly machine: string;
    readonly sentCallback: boolean;
  },
  resolve: MessageResolver = m,
): SignInView {
  const { step, flow, machine } = input;
  const status = (line: string): SignInView => ({ _tag: "status", line });
  switch (step._tag) {
    case "preparing":
      return status(startingLine(machine, resolve));
    case "readingBack":
    case "confirming":
      return status(readingBackLine(machine, resolve));
    case "signingIn":
      break;
    default:
      return { _tag: step._tag };
  }
  if (flow?.phase === "verifying" || flow?.phase === "succeeded") {
    return status(
      input.sentCallback ? callbackLine(machine, resolve) : finishingLine(machine, resolve),
    );
  }
  const interaction = flow?.phase === "waiting" ? flow.interaction : null;
  if (interaction?.type === "deviceCode") {
    return { _tag: "deviceCode", interaction, linkLabel: linkLabel(interaction.url) };
  }
  if (interaction?.type === "browser") {
    return {
      _tag: "browser",
      interaction,
      openLabel:
        input.provider === "claudeAgent"
          ? resolve(msg("Open claude.ai"))
          : resolve(msg("Open sign-in page")),
      paste: interaction.acceptsCallback !== false,
    };
  }
  return status(startingLine(machine, resolve));
}

/** What the sheet says once the account is in, named as the Usage list will name it. */
export function doneLine(
  input: {
    readonly entry: AccountRegistryEntry | null;
    readonly mode: AccountSignInMode;
    readonly fleet: AccountFleet;
    readonly pools: ReadonlyArray<GlancePool>;
  },
  resolve: MessageResolver = m,
): string {
  const { entry, mode, fleet, pools } = input;
  if (entry === null || (mode._tag === "again" && entry.key === mode.accountKey)) {
    return signedInAgainText(resolve);
  }
  const row = pools
    .flatMap((pool) => pool.rows)
    .find((candidate) => candidate.accountKey === entry.key);
  const name =
    entry.label ??
    (row
      ? accountLabel(row, resolve)
      : defaultLabelText(
          {
            label: null,
            scope: entry.scope,
            labelOrdinal: suggestAccountLabelOrdinal(fleet, entry.scope, entry.provider),
          },
          resolve,
        ));
  return addedText(
    name,
    planName(entry.provider, entry.plan),
    addedPoolName(entry, pools, resolve),
    resolve,
  );
}

/** The Add account menu: each provider on each machine the owner can manage. */
export function addAccountChoices<
  Machine extends { readonly environmentId: string; readonly label: string },
>(machines: ReadonlyArray<Machine>) {
  return machines.flatMap((machine) =>
    (["claudeAgent", "codex"] as const).map((provider) => ({
      id: `${provider}:${machine.environmentId}`,
      title: providerName(provider),
      ...(machines.length > 1 ? { subtitle: machine.label } : {}),
      provider,
      machine,
    })),
  );
}
