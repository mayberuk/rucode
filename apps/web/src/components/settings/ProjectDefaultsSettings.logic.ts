import { modelProviderNote } from "@t3tools/client-runtime/settings-models";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { UnifiedSettings } from "@t3tools/contracts/settings";
import { mSource, msg } from "gt-react";
import { resolveEffectiveDefaultModelSelection } from "../../modelSelection";
import {
  resolveDefaultProviderModelSelection,
  resolveProjectDefaultProviderModelSelection,
  type ProviderInstanceEntry,
} from "../../providerInstances";
import type { MessageResolver } from "../../i18n/messages";
import type { AccountPoolBook } from "@t3tools/contracts/accountPools";
import type { AccountPoolKey, AccountProvider } from "@t3tools/contracts/accounts";
import { poolResolver } from "@t3tools/shared/accountPoolBook";


export interface DefaultModelSettingsPresentation {
  readonly selection: ModelSelection | null;
  /** Set when the saved model's provider cannot run; effort stays hidden until it can. */
  readonly providerNote: string | null;
}

export function resolveDefaultModelSettingsPresentation(
  input: {
    readonly entries: ReadonlyArray<ProviderInstanceEntry>;
    readonly providers: ReadonlyArray<ServerProvider>;
    readonly settings: UnifiedSettings;
    readonly projectId: ProjectId | null;
  },
  resolve: MessageResolver = mSource,
): DefaultModelSettingsPresentation {
  const saved = input.settings.defaultModelSelection;
  if (saved === null) {
    const automatic = resolveProjectDefaultProviderModelSelection(
      input.providers,
      input.settings,
      input.projectId,
    );
    return {
      selection: automatic
        ? resolveEffectiveDefaultModelSelection(input.settings, input.providers, automatic)
        : null,
      providerNote: null,
    };
  }

  const savedEntry = input.entries.find((entry) => entry.instanceId === saved.instanceId);
  const resolved = resolveDefaultProviderModelSelection(input.providers, saved);
  // Settings can turn a provider off before the server snapshot catches up, so check both.
  if (
    !savedEntry?.enabled ||
    !savedEntry.isAvailable ||
    resolved?.instanceId !== saved.instanceId
  ) {
    return {
      selection: saved,
      providerNote: modelProviderNote(savedEntry && { ...savedEntry, isAvailable: false }, resolve),
    };
  }
  return {
    selection: resolveEffectiveDefaultModelSelection(input.settings, input.providers, resolved),
    providerNote: null,
  };
}
<<<<<<< ours

function providerNote(entry: ProviderInstanceEntry | undefined, resolve: MessageResolver): string {
  if (!entry) return resolve(msg("This provider is not available on this environment."));
  if (!entry.enabled) return resolve(msg`${{ provider: entry.displayName }} is turned off.`);
  return resolve(msg`${{ provider: entry.displayName }} is unavailable.`);
}

export function projectPoolOptions(
  book: AccountPoolBook,
  provider: AccountProvider,
  saved: readonly (AccountPoolKey | undefined)[],
) {
  const resolve = poolResolver(book);
  const selections = saved.map((id) => {
    const pool = id === undefined ? undefined : resolve(id);
    return pool?.provider === provider ? pool.id : null;
  });
  return {
    value: selections.every((id) => id === selections[0]) ? (selections[0] ?? null) : undefined,
    options: book.pools.flatMap(({ id, provider: kind, existence, settings }) =>
      kind === provider && !existence.removed ? [{ value: id, label: settings.name }] : [],
    ),
  };
}

export function accountPoolLabel(
  book: AccountPoolBook,
  poolId: AccountPoolKey,
  provider: AccountProvider,
) {
  const pools = book.pools.filter((pool) => !pool.existence.removed && pool.provider === provider);
  const index = pools.findIndex((pool) => pool.id === poolId);
  return (
    pools[index]?.settings.name ?? `${provider === "claudeAgent" ? "Claude" : "Codex"} ${index + 1}`
  );
}
||||||| base

function providerNote(entry: ProviderInstanceEntry | undefined, resolve: MessageResolver): string {
  if (!entry) return resolve(msg("This provider is not available on this environment."));
  if (!entry.enabled) return resolve(msg`${{ provider: entry.displayName }} is turned off.`);
  return resolve(msg`${{ provider: entry.displayName }} is unavailable.`);
}
=======
>>>>>>> theirs
