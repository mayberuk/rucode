import { RegistryContext } from "@effect/atom-react";
import { AccountFleetCommands, renamePoolEverywhere } from "@t3tools/client-runtime/state/accounts";
import type { AccountSwitchingSettings, EnvironmentId } from "@t3tools/contracts";
import type { AccountFleet } from "@t3tools/shared/accountRegistry";
import type { PoolSwitchingState } from "@t3tools/shared/accountSwitching";
import { Link } from "@tanstack/react-router";
import * as Effect from "effect/Effect";
import { AtomRegistry } from "effect/reactivity";
import { T, useGT, useLocale, useMessages } from "gt-react";
import { ArrowRightIcon, ChevronRightIcon, SlidersHorizontalIcon } from "lucide-react";
import { useContext, useState } from "react";

import { accountEnvironment } from "../../state/accounts";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { poolDisplayName } from "./addAccountDialog.logic";
import { poolStateText, rulesSummary } from "./accountsInspector.logic";
import type { PoolGroup } from "./accountsSettings.logic";

export function renamePoolOnMachines(
  registry: AtomRegistry.AtomRegistry,
  input: Parameters<typeof renamePoolEverywhere>[0],
) {
  return Effect.runPromise(
    renamePoolEverywhere(input).pipe(
      Effect.provideService(AccountFleetCommands, {
        update: accountEnvironment.update,
        renamePool: accountEnvironment.renamePool,
      }),
      Effect.provideService(AtomRegistry.AtomRegistry, registry),
    ),
  );
}

/** Opens the shared Switching rules, with the values that matter most. */
export function SwitchingRulesRow({
  rules,
  onOpenRules,
}: {
  readonly rules: AccountSwitchingSettings | null;
  readonly onOpenRules: () => void;
}) {
  const resolve = useMessages();
  return (
    <div className="-mx-2.5">
      <button
        type="button"
        className="flex min-h-11 w-full cursor-pointer items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left outline-none hover:bg-black/[0.035] focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset dark:hover:bg-white/[0.08]"
        onClick={onOpenRules}
      >
        <SlidersHorizontalIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
        <span className="min-w-0 flex-1">
          <span className="block truncate text-sm font-medium text-foreground/90">
            <T>Switching rules</T>
          </span>
          {rules === null ? null : (
            <span className="block truncate text-muted-foreground">
              {rulesSummary(rules, resolve)}
            </span>
          )}
        </span>
        <ChevronRightIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
      </button>
    </div>
  );
}

export function PoolInspectorPanel({
  group,
  fleet,
  state,
  rules,
  holders,
  editable,
  labelOf,
  onOpenRules,
}: {
  readonly group: PoolGroup;
  readonly fleet: AccountFleet;
  /** Null until a machine has sent its settings. */
  readonly state: PoolSwitchingState | null;
  readonly rules: AccountSwitchingSettings | null;
  /** The connected machines whose registry holds this pool, which a rename reaches. */
  readonly holders: ReadonlyArray<EnvironmentId>;
  /** Some machine holding the pool lets this session manage accounts. */
  readonly editable: boolean;
  readonly labelOf: (environmentId: EnvironmentId) => string;
  readonly onOpenRules: () => void;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const locale = useLocale();
  const registry = useContext(RegistryContext);
  const [draft, setDraft] = useState<string | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const switching = poolStateText(state, group.accounts.length, resolve);
  const inputId = `inspector-pool-name-${group.key}`;
  const hintId = `${inputId}-hint`;
  const defaultName = poolDisplayName(
    group.key,
    group.provider,
    {
      ...fleet,
      pools: fleet.pools.map((pool) => (pool.key === group.key ? { ...pool, name: null } : pool)),
    },
    resolve,
  );
  const commit = async () => {
    if (draft === null) return;
    const trimmed = draft.trim();
    const name = trimmed === "" ? null : trimmed;
    if (name === (group.named ? group.name : null)) {
      setDraft(null);
      return;
    }
    setFailure(null);
    const { failed } = await renamePoolOnMachines(registry, {
      poolKey: group.key,
      name,
      environmentIds: holders,
    });
    setDraft((current) => (current === draft ? null : current));
    if (failed.length > 0) {
      const machines = new Intl.ListFormat(locale, { type: "conjunction" }).format(
        failed.map(labelOf),
      );
      setFailure(gt`${{ machines }} did not take the change.`);
    }
  };

  return (
    <>
      <div className="px-4 pb-3 text-xs">
        {switching === null ? null : (
          <p className="flex items-center gap-3">
            <span className="text-muted-foreground">
              <T>Switching</T>
            </span>
            <span className="ms-auto font-medium text-foreground/80">{switching}</span>
          </p>
        )}
        <div className="mt-1.5 -ms-2">
          <Button
            size="xs"
            variant="ghost"
            aria-label={gt`Open the ${{ pool: group.name }} forecast on the Usage page`}
            render={<Link to="/usage" search={{ view: "accounts", lanes: group.key }} />}
          >
            <T>Forecast in Usage</T>
            <ArrowRightIcon aria-hidden className="size-3.5" />
          </Button>
        </div>
      </div>
      <div className="border-t border-border/60 px-4 py-1.5 text-xs">
        <SwitchingRulesRow rules={rules} onOpenRules={onOpenRules} />
      </div>
      <div className="flex flex-col gap-1.5 border-t border-border/60 px-4 pt-3 pb-4 text-xs">
        <label htmlFor={inputId} className="font-medium text-muted-foreground">
          <T>Name</T>
        </label>
        <Input
          id={inputId}
          size="sm"
          autoComplete="off"
          maxLength={40}
          disabled={!editable}
          aria-describedby={hintId}
          value={draft ?? (group.named ? group.name : "")}
          placeholder={defaultName}
          onChange={(event) => setDraft(event.target.value)}
          onBlur={() => void commit()}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.nativeEvent.isComposing) void commit();
          }}
        />
        <p id={hintId} className="text-muted-foreground">
          <T>RuCode groups accounts into pools by organization.</T>
        </p>
        {failure === null ? null : (
          <p role="alert" className="text-warning-foreground">
            {failure}
          </p>
        )}
      </div>
    </>
  );
}
