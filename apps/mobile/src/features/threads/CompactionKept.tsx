import { createKeptSummaryStore } from "@t3tools/client-runtime/state/question-inbox";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { KeptSummaryInput } from "@t3tools/contracts/questionInbox";
import { useGT } from "gt-react-native";
import { useSyncExternalStore } from "react";
import { Pressable, ScrollView } from "react-native";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppText as Text } from "../../components/ui/AppText";
import { Sheet } from "../../components/ui/Sheet";
import { questionInboxEnvironment } from "../../state/questionInbox";
import { useAtomCommand } from "../../state/use-atom-command";

const keptSummaries = createKeptSummaryStore();

/** Call from the press that opens the sheet, and from its Retry. */
export function useLoadKeptSummary(environmentId: EnvironmentId) {
  const ask = useAtomCommand(questionInboxEnvironment.keptSummary, { reportFailure: false });
  return (target: KeptSummaryInput) => void keptSummaries.load(environmentId, target, ask);
}

export function CompactionKeptSheet(props: {
  readonly environmentId: EnvironmentId;
  readonly target: KeptSummaryInput;
  readonly onClose: () => void;
}) {
  const { environmentId, target } = props;
  const gt = useGT();
  const load = useLoadKeptSummary(environmentId);
  const answer = useSyncExternalStore(keptSummaries.subscribe, () =>
    keptSummaries.peek(environmentId, target),
  );

  return (
    <Sheet title={gt`Context compacted`} onClose={props.onClose}>
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        contentContainerStyle={{ padding: 20, gap: 12 }}
      >
        {!answer ? (
          <AppActivityIndicator />
        ) : answer.status === "text" ? (
          // An agent wrote this, so it is shown as plain text.
          <Text selectable className="text-sm text-foreground">
            {answer.text}
          </Text>
        ) : answer.status === "empty" ? (
          <Text className="text-sm text-foreground-muted">{gt`Nothing found`}</Text>
        ) : (
          <>
            <Text className="text-sm text-foreground-muted">{gt`Could not load`}</Text>
            <Pressable
              accessibilityRole="button"
              className="active:opacity-70"
              hitSlop={8}
              onPress={() => load(target)}
            >
              <Text className="font-t3-medium text-sm text-foreground">{gt`Retry`}</Text>
            </Pressable>
          </>
        )}
      </ScrollView>
    </Sheet>
  );
}
