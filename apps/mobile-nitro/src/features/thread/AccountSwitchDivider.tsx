import { useAtomValue } from "@effect/atom-react";
import type { AccountSwitchRecord } from "@t3tools/contracts/accountSwitching";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as DateTime from "effect/DateTime";
import * as Atom from "effect/reactivity/Atom";
import { useState } from "react";
import { Text, View } from "nitro-ui-renderer";

import { useFormattingLocale, useMessages } from "../../i18n/messages.ts";
import { useAccountFleet, useSetThreadAccountMode } from "../../state/accounts.ts";
import { useEnvironmentScope } from "../../state/server.ts";
import { environmentThreadShells } from "../../state/threads.ts";
import { Button } from "../../ui/Button.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { useNowMinuteMs } from "../usage/UsageLimits.tsx";
import {
  accountSwitchDetails,
  accountSwitchDivider,
  accountSwitchNames,
} from "./accountSwitchCopy.ts";
import { AccountSwatch, formatSwitchTime } from "./ComposerAccountChip.tsx";

const NO_SHELL = Atom.make(null);

interface AccountSwitchProps {
  /** The thread on screen, which a fork's inherited switch did not move. */
  readonly threadRef: ScopedThreadRef;
  readonly record: AccountSwitchRecord;
}

function useSwitchFleet(record: AccountSwitchRecord) {
  const { fleet, pending, failedEnvironments } = useAccountFleet();
  const fleetReported =
    !pending && fleet.accounts.length > 0 && !failedEnvironments.includes(record.environmentId);
  return { fleet, fleetReported };
}

/** The durable record of a move between accounts; tapping it says why and what happens next. */
export function AccountSwitchDivider(props: AccountSwitchProps) {
  const theme = useTheme();
  const resolve = useMessages();
  const { record } = props;
  const { fleet, fleetReported } = useSwitchFleet(record);
  const [expanded, setExpanded] = useState(false);
  const divider = accountSwitchDivider(
    record,
    accountSwitchNames(fleet, fleetReported, resolve),
    formatSwitchTime,
    resolve,
  );
  // "Back on Main" names one account, so the pair of swatches shows where it came back from.
  const [from, to] = [record.fromAccountKey, record.toAccountKey].map((key) =>
    fleet.accounts.find((account) => account.key === key),
  );
  const swatches = record.reason === "returnAtReset" && from && to ? { from, to } : null;
  const color = theme.muted;
  return (
    <View>
      <Pressable
        onPress={() => setExpanded((current) => !current)}
        layout={{
          flexDirection: "row",
          alignItems: "center",
          gap: 8,
          minHeight: 32,
          paddingLeft: 16,
          paddingRight: 16,
          paddingTop: 8,
          paddingBottom: 8,
        }}
      >
        <View layout={{ flex: 1, height: 1 }} style={{ background: theme.border }} />
        {swatches === null ? (
          <Icon name="arrow.left.arrow.right" size={12} color={color} />
        ) : (
          <View layout={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
            <AccountSwatch icon={swatches.from.icon} color={swatches.from.color} />
            <Icon name="arrow.right" size={12} color={theme.iconSubtle} />
            <AccountSwatch icon={swatches.to.icon} color={swatches.to.color} />
          </View>
        )}
        <Text fontSize={12} color={color} numberOfLines={2} layout={{ flexShrink: 1 }}>
          {divider.label}
        </Text>
        <Icon name={expanded ? "chevron.down" : "chevron.right"} size={10} color={color} />
        <View layout={{ flex: 1, height: 1 }} style={{ background: theme.border }} />
      </Pressable>
      {expanded ? <AccountSwitchDetails {...props} /> : null}
    </View>
  );
}

// Mounted only while expanded, so a long thread's dividers do not each follow the thread and clock.
function AccountSwitchDetails(props: AccountSwitchProps) {
  const { threadRef, record } = props;
  const theme = useTheme();
  const resolve = useMessages();
  const locale = useFormattingLocale();
  const nowMs = useNowMinuteMs();
  const setAccountMode = useSetThreadAccountMode();
  const canOperate = useEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope);
  const { fleet, fleetReported } = useSwitchFleet(record);
  const shell = useAtomValue(
    record.threadId === threadRef.threadId
      ? environmentThreadShells.threadShellAtom(threadRef)
      : NO_SHELL,
  );
  const { rows, actions } = accountSwitchDetails(
    {
      record,
      fleet,
      fleetReported,
      thread:
        shell === null
          ? null
          : {
              environmentId: threadRef.environmentId,
              instanceId: shell.providerInstanceId,
              accountMode: shell.accountMode,
            },
      now: DateTime.makeUnsafe(nowMs),
      formatAt: formatSwitchTime,
      locale,
    },
    resolve,
  );
  return (
    <View layout={{ gap: 6, paddingLeft: 20, paddingRight: 20, paddingBottom: 12 }}>
      {rows.map((row) => (
        <View key={row.key} layout={{ flexDirection: "row", gap: 12 }}>
          <Text fontSize={12} color={theme.muted} layout={{ width: 80 }}>
            {row.label}
          </Text>
          <Text fontSize={12} color={theme.foreground} numberOfLines={0} layout={{ flex: 1 }}>
            {row.value}
          </Text>
        </View>
      ))}
      {actions.length === 0 || !canOperate ? null : (
        <View
          layout={{
            flexDirection: "row",
            flexWrap: "wrap",
            justifyContent: "flex-end",
            gap: 8,
            marginTop: 4,
          }}
        >
          {actions.map((action) => (
            <Button
              key={action.kind}
              compact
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
