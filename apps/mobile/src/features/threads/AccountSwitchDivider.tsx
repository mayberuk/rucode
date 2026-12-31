import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { AccountSwitchRecord } from "@t3tools/contracts/accountSwitching";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import { useMessages } from "gt-react-native";
import { Pressable, View, type ColorValue } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { useFormattingLocale } from "../../i18n/formattingLocale";
import { useNowMinuteMs } from "../../lib/clock";
import { useAccountFleet, useSetThreadAccountMode } from "../../state/accounts";
import { useQuietThreadShell } from "../../state/entities";
import { AccountSwatch } from "../usage/AccountGlanceRow";
import {
  accountSwitchDetails,
  accountSwitchDivider,
  accountSwitchNames,
} from "./accountSwitchCopy";
import { ThreadContextDivider } from "./thread-context-divider";

interface AccountSwitchProps {
  readonly environmentId: EnvironmentId;
  /** The thread on screen, which a fork's inherited switch did not move. */
  readonly threadId: ThreadId;
  readonly record: AccountSwitchRecord;
  readonly formatTime: (input: string) => string;
}

function useAccountSwitchNames(record: AccountSwitchRecord) {
  const resolve = useMessages();
  const { fleet, pending, failedEnvironments } = useAccountFleet();
  const fleetReported =
    !pending && fleet.accounts.length > 0 && !failedEnvironments.includes(record.environmentId);
  return { resolve, fleet, fleetReported };
}

/** The durable record of a move between accounts; tapping it says why and what happens next. */
export function AccountSwitchDivider(
  props: AccountSwitchProps & {
    readonly expanded: boolean;
    readonly onToggle: () => void;
    readonly iconColor: ColorValue;
  },
) {
  const { record, formatTime, iconColor } = props;
  const { resolve, fleet, fleetReported } = useAccountSwitchNames(record);
  const divider = accountSwitchDivider(
    record,
    accountSwitchNames(record, fleet, fleetReported, resolve),
    (at) => formatTime(DateTime.formatIso(at)),
    resolve,
  );
  // "Back on Main" names one account, so the pair of swatches shows where it came back from.
  const [from, to] = [record.fromAccountKey, record.toAccountKey].map((key) =>
    fleet.accounts.find((account) => account.key === key),
  );
  const swatches = record.reason === "returnAtReset" && from && to ? { from, to } : null;
  return (
    <View>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={divider.accessibilityLabel}
        accessibilityState={{ expanded: props.expanded }}
        hitSlop={{ top: 8, bottom: 8 }}
        onPress={props.onToggle}
        className="active:opacity-70"
      >
        <ThreadContextDivider
          label={divider.label}
          icon={swatches ? undefined : "arrow.left.arrow.right"}
          iconColor={iconColor}
        >
          {swatches ? (
            <View className="flex-row items-center gap-1">
              <AccountSwatch icon={swatches.from.icon} color={swatches.from.color} />
              <SymbolView name="arrow.right" size={12} tintColor={iconColor} />
              <AccountSwatch icon={swatches.to.icon} color={swatches.to.color} />
            </View>
          ) : null}
          <SymbolView
            name={props.expanded ? "chevron.down" : "chevron.right"}
            size={12}
            tintColor={iconColor}
          />
        </ThreadContextDivider>
      </Pressable>
      {props.expanded ? <AccountSwitchDetails {...props} /> : null}
    </View>
  );
}

// Mounted only while expanded, so a long thread's dividers do not each follow the thread and clock.
function AccountSwitchDetails(props: AccountSwitchProps) {
  const { environmentId, threadId, record, formatTime } = props;
  const { resolve, fleet, fleetReported } = useAccountSwitchNames(record);
  const locale = useFormattingLocale();
  const nowMs = useNowMinuteMs();
  const setAccountMode = useSetThreadAccountMode();
  const threadRef = scopeThreadRef(environmentId, threadId);
  const shell = useQuietThreadShell(record.threadId === threadId ? threadRef : null);
  const { rows, actions } = accountSwitchDetails(
    {
      record,
      fleet,
      fleetReported,
      thread:
        shell === null
          ? null
          : {
              environmentId,
              instanceId: shell.providerInstanceId,
              accountMode: shell.accountMode,
            },
      now: DateTime.makeUnsafe(nowMs),
      formatAt: (at) => formatTime(DateTime.formatIso(at)),
      locale,
    },
    resolve,
  );
  return (
    <View className="mb-3 gap-1.5 px-1">
      {rows.map((row) => (
        <View key={row.key} accessible className="flex-row gap-3">
          <Text className="w-20 text-xs text-foreground-muted">{row.label}</Text>
          <Text className="flex-1 text-xs text-foreground">{row.value}</Text>
        </View>
      ))}
      {actions.length === 0 ? null : (
        <View className="mt-1.5 flex-row flex-wrap justify-end gap-2">
          {actions.map((action) => (
            <Button
              key={action.kind}
              size="compact"
              tone={action.kind === "pin" ? "secondary" : "text"}
              label={action.label}
              onPress={() => setAccountMode(threadRef, action.mode)}
            />
          ))}
        </View>
      )}
    </View>
  );
}
