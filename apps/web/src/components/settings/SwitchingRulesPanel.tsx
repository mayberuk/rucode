import {
  DEFAULT_ACCOUNT_SWITCHING_SETTINGS,
  type AccountSwitchingSettings,
} from "@t3tools/contracts";
import { AUTOMATIC_SWITCHING_PROVIDERS } from "@t3tools/shared/accountSwitching";
import { T, useGT, useMessages } from "gt-react";
import { ChevronRightIcon, TriangleAlertIcon, XIcon } from "lucide-react";
import { useId, useRef, useState, type ReactNode } from "react";

import { useUpdatePrimarySettings } from "../../hooks/useSettings";
import { Alert, AlertDescription, AlertTitle } from "../ui/alert";
import { Button } from "../ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { NumberField, NumberFieldGroup, NumberFieldInput } from "../ui/number-field";
import { Skeleton } from "../ui/skeleton";
import { Switch } from "../ui/switch";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { useSwitchingRulesSource } from "./accountsSettingsView";
import {
  editRules,
  idleRuleLabel,
  moveEarlyHint,
  moveEarlyLabel,
  movesEarly,
  parseRuleValue,
  resendRules,
  resetRules,
  ruleRangeError,
  shownRuleValue,
  unconfirmedRules,
  type PendingRules,
  type RuleField,
} from "./switchingRules.logic";

/** The last save that some machine did not take, kept to send again. */
interface FailedSave {
  readonly session: number;
  readonly edit: PendingRules;
}

/** A field the owner has typed in and not yet saved. */
interface Draft {
  readonly value: number | null;
  readonly invalid: boolean;
}

const NUMBER_FORMAT: Intl.NumberFormatOptions = { useGrouping: false };

export function SwitchingRulesPanel({ onClose }: { readonly onClose: () => void }) {
  const gt = useGT();
  const resolve = useMessages();
  const { settings: stored, sourceId, connected, loading, error } = useSwitchingRulesSource();
  const update = useUpdatePrimarySettings();
  const switchId = useId();
  const moveEarlyId = useId();
  const [pending, setPending] = useState<PendingRules>({});
  const [drafts, setDrafts] = useState<Partial<Record<RuleField, Draft>>>({});
  const [failed, setFailed] = useState<FailedSave | null>(null);
  const latestSave = useRef(0);

  // The outcome of a save cut off by a dropped connection, or sent to a machine that has since
  // stopped being the one shown, is unknown: only the server's value is shown after it. Otherwise
  // an edit stays pending until the shown machine reports it.
  const linked = connected ? sourceId : null;
  const [session, setSession] = useState({ linked, id: 0 });
  if (session.linked !== linked) {
    setSession({ linked, id: session.id + 1 });
    setPending({});
    setDrafts({});
  }
  if (stored !== null) {
    const left = unconfirmedRules(stored, pending);
    if (Object.keys(left).length !== Object.keys(pending).length) setPending(left);
  }

  const disabled = stored === null || !connected;
  const current: AccountSwitchingSettings | null =
    stored === null ? null : { ...stored, ...pending };

  const submit = (rules: AccountSwitchingSettings, edit: PendingRules) => {
    latestSave.current += 1;
    const mine = latestSave.current;
    const sentIn = session.id;
    setFailed(null);
    update(
      { accountSwitching: rules },
      {
        onFailed: () => {
          if (latestSave.current === mine) setFailed({ session: sentIn, edit });
        },
        onSaved: () => {
          if (latestSave.current === mine) setFailed(null);
        },
      },
    );
  };
  const send = (next: ReturnType<typeof editRules>, edit: PendingRules) => {
    setPending(next.pending);
    if (next.send !== null) submit(next.send, edit);
  };
  const forget = (field: RuleField) =>
    setDrafts((all) => {
      const rest = { ...all };
      delete rest[field];
      return rest;
    });

  const rule = (field: RuleField, label: string, hint: string, unit: ReactNode) => {
    const draft = drafts[field];
    return (
      <RuleRow
        label={label}
        hint={hint}
        unit={unit}
        disabled={disabled}
        value={
          draft !== undefined
            ? draft.value
            : current === null
              ? null
              : shownRuleValue(field, current[field])
        }
        error={draft?.invalid ? ruleRangeError(field, resolve) : null}
        onChange={(value) => setDrafts((all) => ({ ...all, [field]: { value, invalid: false } }))}
        onCommit={(value) => {
          if (stored === null) return;
          const parsed = parseRuleValue(field, value);
          if (parsed === null) {
            setDrafts((all) => ({ ...all, [field]: { value, invalid: true } }));
            return;
          }
          forget(field);
          const edit = { [field]: parsed };
          send(editRules(stored, pending, edit), edit);
        }}
      />
    );
  };

  const percentLeft = <T>% left</T>;

  return (
    <aside
      aria-label={gt`Switching rules`}
      className="flex w-80 shrink-0 flex-col overflow-y-auto border-s bg-background max-md:absolute max-md:inset-0 max-md:w-full"
    >
      <div className="flex items-center justify-between gap-2 px-4 pt-3">
        <h2 className="text-sm font-medium text-foreground">
          <T>Switching rules</T>
        </h2>
        <Button
          size="icon-xs"
          variant="ghost-muted"
          aria-label={gt`Close switching rules`}
          onClick={onClose}
        >
          <XIcon className="size-3.5" />
        </Button>
      </div>
      <div className="flex flex-col gap-5 px-4 py-3">
        {loading ? (
          <div role="status" aria-label={gt`Loading switching rules`}>
            <Skeleton className="h-4 w-40" />
          </div>
        ) : null}
        {stored === null && !loading ? (
          <Alert variant="error">
            <TriangleAlertIcon />
            <AlertTitle>
              <T>Couldn't load switching rules</T>
            </AlertTitle>
            <AlertDescription>{error ?? gt`Connect a machine to load them.`}</AlertDescription>
          </Alert>
        ) : null}
        {stored !== null && !connected ? (
          <p className="text-xs text-warning-foreground">
            <T>Not connected. Reconnect to change these rules.</T>
          </p>
        ) : null}

        <Collapsible>
          <CollapsibleTrigger className="group flex items-center gap-1.5 rounded-sm text-xs text-muted-foreground outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring">
            <ChevronRightIcon aria-hidden className="size-3.5 group-data-panel-open:rotate-90" />
            <T>How switching works</T>
          </CollapsibleTrigger>
          <CollapsiblePanel>
            <ol className="list-decimal space-y-1 ps-9 pt-2 text-xs text-muted-foreground">
              <li>
                <T>New threads go where allowance would otherwise go unused</T>
              </li>
              <li>
                <T>Running threads move between turns at a switch point</T>
              </li>
              <li>
                <T>Pinned threads wait for the reset</T>
              </li>
            </ol>
          </CollapsiblePanel>
        </Collapsible>

        <div className="flex items-center justify-between gap-3">
          <HintLabel
            htmlFor={switchId}
            hint={
              AUTOMATIC_SWITCHING_PROVIDERS.includes("claudeAgent")
                ? gt`Off stops automatic moves and new-thread picks. Pins still apply.`
                : gt`Codex accounts only; Claude accounts move when you pin them. Off stops automatic moves and new-thread picks.`
            }
          >
            <T>Switch automatically</T>
          </HintLabel>
          <Switch
            id={switchId}
            disabled={disabled}
            checked={current?.automatic ?? false}
            onCheckedChange={(automatic) => {
              if (stored === null) return;
              send(editRules(stored, pending, { automatic }), { automatic });
            }}
          />
        </div>

        <fieldset className="flex flex-col gap-2">
          <legend className="pb-2 text-xs font-medium text-muted-foreground">
            <T>Move at</T>
          </legend>
          {rule(
            "moveAtFiveHourLeftPercent",
            gt`5-hour window`,
            gt`Move when the 5-hour window has this much left.`,
            percentLeft,
          )}
          {rule(
            "moveAtWeeklyLeftPercent",
            gt`Weekly window`,
            gt`Move when the weekly window has this much left.`,
            percentLeft,
          )}
          {rule(
            "moveWhenIdleLeftPercent",
            current === null ? gt`When idle` : idleRuleLabel(current.idleAfterMinutes, resolve),
            gt`A thread idle this long moves at this point.`,
            percentLeft,
          )}
          <div className="flex items-center justify-between gap-3">
            <HintLabel htmlFor={moveEarlyId} hint={moveEarlyHint(resolve)}>
              {moveEarlyLabel(resolve)}
            </HintLabel>
            <Switch
              id={moveEarlyId}
              disabled={disabled}
              checked={current !== null && movesEarly(current)}
              onCheckedChange={(moveOnForecast) => {
                if (stored !== null) {
                  send(editRules(stored, pending, { moveOnForecast }), { moveOnForecast });
                }
              }}
            />
          </div>
        </fieldset>

        <fieldset className="flex flex-col gap-2">
          <legend className="pb-2 text-xs font-medium text-muted-foreground">
            <T>Before moving</T>
          </legend>
          {rule(
            "waitIfResetWithinMinutes",
            gt`Wait if reset within`,
            gt`Stay when the window resets within this time.`,
            <T>min</T>,
          )}
          {rule(
            "extraRoomPercent",
            gt`Extra room needed`,
            gt`The other account needs at least this much more left.`,
            "%",
          )}
          {rule(
            "compactOverTokens",
            gt`Compact over`,
            gt`A larger context is compacted on the old account before it moves.`,
            <T>k tokens</T>,
          )}
        </fieldset>

        <div className="flex min-h-7 flex-wrap items-center gap-2">
          <Button
            size="xs"
            variant="outline"
            disabled={disabled}
            onClick={() => {
              if (stored === null) return;
              setDrafts({});
              send(resetRules(stored), DEFAULT_ACCOUNT_SWITCHING_SETTINGS);
            }}
          >
            <T>Reset to defaults</T>
          </Button>
          {failed !== null && failed.session === session.id ? (
            <span className="ms-auto flex items-center gap-2 text-xs text-warning-foreground">
              <span role="status">
                <T>Not saved yet</T>
              </span>
              <Button
                size="xs"
                variant="ghost"
                disabled={stored === null}
                onClick={() => {
                  if (stored !== null) send(resendRules(stored, pending, failed.edit), failed.edit);
                }}
              >
                <T>Try again</T>
              </Button>
            </span>
          ) : null}
        </div>
      </div>
    </aside>
  );
}

/** A label whose explanation opens on hover or focus. */
function HintLabel({
  htmlFor,
  hint,
  children,
}: {
  readonly htmlFor: string;
  readonly hint: string;
  readonly children: ReactNode;
}) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <label
            htmlFor={htmlFor}
            tabIndex={0}
            className="min-w-0 flex-1 rounded-sm text-sm text-foreground outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          />
        }
      >
        {children}
      </TooltipTrigger>
      <TooltipPopup side="left">{hint}</TooltipPopup>
    </Tooltip>
  );
}

function RuleRow({
  label,
  hint,
  unit,
  value,
  error,
  disabled,
  onChange,
  onCommit,
}: {
  readonly label: string;
  readonly hint: string;
  readonly unit: ReactNode;
  readonly value: number | null;
  readonly error: string | null;
  readonly disabled: boolean;
  readonly onChange: (value: number | null) => void;
  readonly onCommit: (value: number | null) => void;
}) {
  const id = useId();
  const errorId = `${id}-error`;
  // A step (arrow keys) commits at once, but the field saves on blur, where Base UI reports nothing
  // new for a value it already committed.
  const stepped = useRef<{ readonly value: number | null } | null>(null);
  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-center gap-2">
        <HintLabel htmlFor={id} hint={hint}>
          {label}
        </HintLabel>
        <NumberField
          id={id}
          size="sm"
          className="w-20 shrink-0"
          format={NUMBER_FORMAT}
          disabled={disabled}
          value={value}
          onValueChange={(next, details) => {
            // Base UI commits typed text right after this field's blur handler, so a step typed
            // over must not be committed first.
            if (
              details.reason === "input-change" ||
              details.reason === "input-clear" ||
              details.reason === "input-paste"
            ) {
              stepped.current = null;
            }
            onChange(next);
          }}
          onValueCommitted={(next, details) => {
            if (details.reason === "input-blur" || details.reason === "input-clear") {
              stepped.current = null;
              onCommit(next);
            } else stepped.current = { value: next };
          }}
        >
          <NumberFieldGroup>
            <NumberFieldInput
              onChange={() => {
                stepped.current = null;
              }}
              onBlur={() => {
                const step = stepped.current;
                stepped.current = null;
                if (step !== null) onCommit(step.value);
              }}
              aria-invalid={error !== null || undefined}
              aria-describedby={error === null ? undefined : errorId}
            />
          </NumberFieldGroup>
        </NumberField>
        <span className="w-14 shrink-0 text-xs text-muted-foreground">{unit}</span>
      </div>
      {error === null ? null : (
        <p id={errorId} role="alert" className="text-xs text-destructive">
          {error}
        </p>
      )}
    </div>
  );
}
