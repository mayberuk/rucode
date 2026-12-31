import { resolveProviderInstanceDisplayName } from "@t3tools/client-runtime/state/provider-instance-display";
import {
  isAtomCommandOutcomeUnknown,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ChiefError } from "@t3tools/contracts/chief";
import {
  CoordinatorError,
  CoordinatorScope,
  type CoordinatorProfile,
} from "@t3tools/contracts/coordinator";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as Schema from "effect/Schema";
import { useGT } from "gt-react";
import { CircleAlertIcon, FolderGit2Icon, HashIcon, XIcon } from "lucide-react";
import { useId, useState, type FormEvent } from "react";

import { createCoordinator, updateCoordinator } from "../../rpc/coordinator";
import { useAtomCommand } from "../../state/use-atom-command";
import { refreshCoordinatorFeed } from "../coordinator/useCoordinator";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";

const NAME_MAX = 40;
const isCoordinatorError = Schema.is(CoordinatorError);
const isChiefError = Schema.is(ChiefError);
const isScopePatterns = Schema.is(CoordinatorScope.fields.patterns);

export type CommandOutcome =
  | { readonly kind: "done" }
  | { readonly kind: "unknown" }
  | { readonly kind: "refused"; readonly detail: string | null };

/** A reply lost with the socket leaves the server's state unknown, so it is not a refusal. */
export function commandOutcome(result: AtomCommandResult<unknown, unknown>): CommandOutcome {
  if (result._tag === "Success") return { kind: "done" };
  if (isAtomCommandOutcomeUnknown(result)) return { kind: "unknown" };
  const error = squashAtomCommandFailure(result);
  return {
    kind: "refused",
    detail:
      isCoordinatorError(error) || isChiefError(error)
        ? error.detail
        : error instanceof Error && error.message !== ""
          ? error.message
          : null,
  };
}

export function ScopePatternIcon({ pattern }: { readonly pattern: string }) {
  const Icon = pattern.includes("/") ? FolderGit2Icon : HashIcon;
  return <Icon aria-hidden className="size-3 shrink-0" />;
}

const usableProviders = (providers: ReadonlyArray<ServerProvider>) =>
  providers.filter(
    (provider) => provider.enabled && provider.status !== "disabled" && provider.models.length > 0,
  );

const defaultModel = (provider: ServerProvider | undefined) =>
  (provider?.models.find((model) => model.isDefault) ?? provider?.models[0])?.slug ?? null;

export function CoordinatorProfileDialog({
  environmentId,
  environmentLabel,
  profile,
  providers,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  /** Null creates a coordinator; a profile edits it. */
  readonly profile: CoordinatorProfile | null;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const id = useId();
  const create = useAtomCommand(createCoordinator, { reportFailure: false });
  const update = useAtomCommand(updateCoordinator, { reportFailure: false });
  const choices = usableProviders(providers);
  const [name, setName] = useState(profile?.name ?? "");
  const [patterns, setPatterns] = useState<ReadonlyArray<string>>(profile?.scope.patterns ?? []);
  const [unmatched, setUnmatched] = useState(profile?.scope.unmatched ?? true);
  const [draftPattern, setDraftPattern] = useState("");
  const [patternInvalid, setPatternInvalid] = useState(false);
  const [budget, setBudget] = useState("");
  // The provider list can arrive after the dialog opens, so the default follows it until picked.
  const [pickedProviderId, setProviderId] = useState<ServerProvider["instanceId"] | null>(null);
  const providerId = pickedProviderId ?? choices[0]?.instanceId ?? null;
  const provider = choices.find((choice) => choice.instanceId === providerId);
  const [pickedModel, setModel] = useState<string | null>(null);
  const model = pickedModel ?? defaultModel(provider);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const trimmedName = name.trim();
  const budgetUsd = Number(budget);
  // An existing limit has its own row: sending it from here would make an old one start stopping work.
  const budgetValid =
    profile !== null || (budget.trim() !== "" && Number.isFinite(budgetUsd) && budgetUsd > 0);
  const modelValid =
    profile !== null ||
    (provider !== undefined &&
      model !== null &&
      provider.models.some((entry) => entry.slug === model));
  const canSubmit =
    !busy && trimmedName.length > 0 && trimmedName.length <= NAME_MAX && budgetValid && modelValid;

  const addPattern = () => {
    const candidate = draftPattern.trim();
    if (candidate === "") return;
    if (!isScopePatterns([candidate])) {
      setPatternInvalid(true);
      return;
    }
    setPatterns((current) => (current.includes(candidate) ? current : [...current, candidate]));
    setDraftPattern("");
    setPatternInvalid(false);
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!canSubmit) return;
    // A draft already refused under the field is left out rather than blocking a second time.
    const draft = patternInvalid ? "" : draftPattern.trim();
    const scoped = draft === "" || patterns.includes(draft) ? [...patterns] : [...patterns, draft];
    if (!isScopePatterns(scoped)) {
      setPatternInvalid(true);
      return;
    }
    setBusy(true);
    setError(null);
    const scope = { patterns: scoped, unmatched };
    const result =
      profile === null
        ? await create({
            environmentId,
            input: {
              name: trimmedName,
              scope,
              providerInstanceId: provider!.instanceId,
              model: model!,
              dailyBudgetUsd: budgetUsd,
            },
          })
        : await update({ environmentId, input: { name: trimmedName, scope } });
    const outcome = commandOutcome(result);
    setBusy(false);
    if (outcome.kind === "refused") {
      setError(
        outcome.detail ??
          (profile === null
            ? gt`The coordinator was not created.`
            : gt`The coordinator was not saved.`),
      );
      return;
    }
    if (outcome.kind === "unknown") refreshCoordinatorFeed(environmentId);
    onClose();
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
    >
      <DialogPopup>
        <form onSubmit={(event) => void submit(event)} className="contents">
          <DialogHeader>
            <DialogTitle>
              {profile === null ? gt`Create a coordinator` : gt`Edit ${{ name: profile.name }}`}
            </DialogTitle>
            <DialogDescription>{environmentLabel}</DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <div className="grid gap-1.5">
              <Label htmlFor={`${id}-name`}>{gt`Name`}</Label>
              <Input
                id={`${id}-name`}
                maxLength={NAME_MAX}
                value={name}
                onChange={(event) => setName(event.target.value)}
              />
            </div>
            {profile === null ? (
              choices.length === 0 ? (
                <p className="text-xs text-muted-foreground">
                  {gt`This server has no provider ready to run a coordinator.`}
                </p>
              ) : (
                <div className="grid gap-3 sm:grid-cols-2">
                  <div className="grid gap-1.5">
                    <Label id={`${id}-provider`}>{gt`Provider`}</Label>
                    <Select
                      value={providerId}
                      onValueChange={(next) => {
                        if (next === null) return;
                        setProviderId(next);
                        setModel(null);
                      }}
                    >
                      <SelectTrigger aria-labelledby={`${id}-provider`}>
                        <SelectValue>
                          {(value: string) => {
                            const chosen = choices.find((choice) => choice.instanceId === value);
                            return chosen ? resolveProviderInstanceDisplayName(chosen) : null;
                          }}
                        </SelectValue>
                      </SelectTrigger>
                      <SelectPopup alignItemWithTrigger={false}>
                        {choices.map((choice) => (
                          <SelectItem key={choice.instanceId} value={choice.instanceId}>
                            {resolveProviderInstanceDisplayName(choice)}
                          </SelectItem>
                        ))}
                      </SelectPopup>
                    </Select>
                  </div>
                  <div className="grid gap-1.5">
                    <Label id={`${id}-model`}>{gt`Model`}</Label>
                    <Select
                      value={model}
                      onValueChange={(next) => {
                        if (next !== null) setModel(next);
                      }}
                    >
                      <SelectTrigger aria-labelledby={`${id}-model`}>
                        <SelectValue>
                          {(value: string) =>
                            provider?.models.find((entry) => entry.slug === value)?.name ?? null
                          }
                        </SelectValue>
                      </SelectTrigger>
                      <SelectPopup alignItemWithTrigger={false}>
                        {(provider?.models ?? []).map((entry) => (
                          <SelectItem key={entry.slug} value={entry.slug}>
                            {entry.name}
                          </SelectItem>
                        ))}
                      </SelectPopup>
                    </Select>
                  </div>
                </div>
              )
            ) : null}
            <fieldset className="grid gap-2">
              <legend className="mb-1.5 text-sm font-medium">{gt`Scope`}</legend>
              {patterns.length > 0 ? (
                <ul aria-label={gt`Scope patterns`} className="flex flex-wrap gap-1">
                  {patterns.map((pattern) => (
                    <li key={pattern}>
                      <Badge variant="outline" size="lg">
                        <ScopePatternIcon pattern={pattern} />
                        {pattern}
                        <Button
                          type="button"
                          size="icon-micro"
                          variant="ghost"
                          aria-label={gt`Remove ${{ pattern }}`}
                          onClick={() =>
                            setPatterns((current) => current.filter((entry) => entry !== pattern))
                          }
                        >
                          <XIcon />
                        </Button>
                      </Badge>
                    </li>
                  ))}
                </ul>
              ) : null}
              <div className="flex items-center gap-2">
                <Input
                  aria-label={gt`Scope pattern`}
                  aria-invalid={patternInvalid || undefined}
                  placeholder={gt({
                    context: "example scope patterns",
                  })`github.com/owner/* · TICKET-*`}
                  className="min-w-0 flex-1"
                  value={draftPattern}
                  onChange={(event) => {
                    setDraftPattern(event.target.value);
                    setPatternInvalid(false);
                  }}
                  onKeyDown={(event) => {
                    if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
                    event.preventDefault();
                    addPattern();
                  }}
                />
                <Button
                  type="button"
                  variant="outline"
                  disabled={draftPattern.trim() === ""}
                  onClick={addPattern}
                >
                  {gt`Add`}
                </Button>
              </div>
              {patternInvalid ? (
                <p role="alert" className="text-xs text-destructive-foreground">
                  {gt`Use a repository like github.com/owner/* or a ticket key like MOBILE-*.`}
                </p>
              ) : null}
              <div className="flex items-center justify-between gap-3">
                <Label htmlFor={`${id}-unmatched`}>{gt`Anything unmatched`}</Label>
                <Switch id={`${id}-unmatched`} checked={unmatched} onCheckedChange={setUnmatched} />
              </div>
            </fieldset>
            {profile === null ? (
              <div className="grid gap-1.5">
                <Label htmlFor={`${id}-budget`}>{gt`Daily budget (USD)`}</Label>
                <Input
                  id={`${id}-budget`}
                  type="number"
                  inputMode="decimal"
                  min="0"
                  step="any"
                  className="w-32"
                  value={budget}
                  onChange={(event) => setBudget(event.target.value)}
                />
              </div>
            ) : null}
            {error === null ? null : (
              <p
                role="alert"
                className="flex items-center gap-1.5 text-xs text-destructive-foreground"
              >
                <CircleAlertIcon aria-hidden className="size-3.5 shrink-0" />
                <span className="min-w-0 wrap-anywhere">{error}</span>
              </p>
            )}
          </DialogPanel>
          <DialogFooter>
            <Button type="button" variant="outline" disabled={busy} onClick={onClose}>
              {gt`Cancel`}
            </Button>
            <Button type="submit" disabled={!canSubmit}>
              {profile === null
                ? busy
                  ? gt`Creating…`
                  : gt`Create`
                : busy
                  ? gt`Saving…`
                  : gt`Save`}
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}
