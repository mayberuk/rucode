import { createKeptSummaryStore } from "@t3tools/client-runtime/state/question-inbox";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { KeptSummaryInput } from "@t3tools/contracts/questionInbox";
import { msg } from "gt-i18n";
import { useSyncExternalStore } from "react";
import { useRoute } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import { questionInboxEnvironment } from "../../state/questionInbox.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { ActivityIndicator } from "../../ui/ActivityIndicator.tsx";
import { Button } from "../../ui/Button.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";

const keptSummaries = createKeptSummaryStore();

/** Call from the press that opens the sheet, and from its Retry. */
export function loadKeptSummary(environmentId: EnvironmentId, target: KeptSummaryInput) {
  void keptSummaries.load(environmentId, target, (request) =>
    runAtomCommand(appAtomRegistry, questionInboxEnvironment.keptSummary, request, {
      reportFailure: false,
    }),
  );
}

/** apps/mobile's CompactionKeptSheet: the text a compaction kept. */
export function CompactionKeptSheet() {
  const theme = useTheme();
  const m = useMessages();
  const params = useRoute().params as DetailRoutes["CompactionKept"];
  const { environmentId, threadId, completedAt } = params;
  const answer = useSyncExternalStore(keptSummaries.subscribe, () =>
    keptSummaries.peek(environmentId, { threadId, completedAt }),
  );

  return (
    <ScrollPage
      gap={12}
      paddingTop={12}
      paddingBottom={24}
      paddingHorizontal={20}
      background={theme.sheet}
    >
      {!answer ? (
        <View layout={{ flexDirection: "row", justifyContent: "center" }}>
          <ActivityIndicator />
        </View>
      ) : answer.status === "text" ? (
        // An agent wrote this, so it is shown as plain text.
        <Text fontSize={14} lineHeight={20} color={theme.foreground} numberOfLines={0}>
          {answer.text}
        </Text>
      ) : answer.status === "empty" ? (
        <Text fontSize={14} color={theme.secondary}>
          {m(msg("Nothing found"))}
        </Text>
      ) : (
        <>
          <Text fontSize={14} color={theme.secondary}>
            {m(msg("Could not load"))}
          </Text>
          <View layout={{ flexDirection: "row", justifyContent: "flex-start" }}>
            <Button
              label={m(msg("Retry"))}
              tone="secondary"
              onPress={() => loadKeptSummary(environmentId, { threadId, completedAt })}
            />
          </View>
        </>
      )}
    </ScrollPage>
  );
}
