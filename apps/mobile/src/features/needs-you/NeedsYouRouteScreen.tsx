import { RegistryContext, useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, ReadyToTryItem } from "@t3tools/contracts";
import { useNavigation } from "@react-navigation/native";
import { useGT } from "gt-react-native";
import { use, useState } from "react";
import { Pressable, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppBar } from "../../components/ui/AppBar";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { EmptyState } from "../../components/ui/EmptyState";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { useEnvironments } from "../../state/environments";
import { questionInboxAtom, questionInboxEnvironment } from "../../state/questionInbox";
import { useAtomCommand } from "../../state/use-atom-command";
import { useRetryEnvironment } from "../connection/useRetryEnvironment";
import { screenNotices, type EnvironmentProblem } from "./needsYou.logic";
import { QuestionRow, ReadyRow, type RowPlace } from "./NeedsYouRows";

function SectionTitle(props: { readonly title: string }) {
  return (
    <Text
      accessibilityRole="header"
      className="px-5 pb-1 pt-4 font-t3-medium text-xs text-foreground-muted"
    >
      {props.title}
    </Text>
  );
}

/** The folded entries, read only when opened: the live list leaves them out. */
function OlderReady(props: { readonly placeOf: (environmentId: EnvironmentId) => RowPlace }) {
  const gt = useGT();
  const total = useAtomValue(questionInboxAtom, (view) => view.inbox.olderTotal);
  const environmentIds = useAtomValue(questionInboxAtom, (view) => view.withOlder);
  const readOlder = useAtomCommand(questionInboxEnvironment.readyOlder, {
    label: "ready to try older",
    reportFailure: false,
  });
  const [open, setOpen] = useState(false);
  const [state, setState] = useState<{
    readonly loading: boolean;
    readonly failed: boolean;
    readonly items: ReadonlyArray<ReadyToTryItem & { readonly environmentId: EnvironmentId }>;
  }>({ loading: false, failed: false, items: [] });
  const load = async () => {
    setState((current) => ({ ...current, loading: true, failed: false }));
    const results = await Promise.all(
      environmentIds.map(async (environmentId) => ({
        environmentId,
        result: await readOlder({ environmentId, input: {} }),
      })),
    );
    setState({
      loading: false,
      failed: results.some(({ result }) => result._tag === "Failure"),
      items: results.flatMap(({ environmentId, result }) =>
        result._tag === "Success"
          ? result.value.items.map((item) => ({ ...item, environmentId }))
          : [],
      ),
    });
  };
  if (total === 0) return null;
  return (
    <View>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        className="px-5 py-4"
        onPress={() => {
          setOpen(!open);
          if (!open) void load();
        }}
      >
        <Text className="font-t3-medium text-xs text-foreground-muted">
          {`${gt`Older`} ${total}`}
        </Text>
      </Pressable>
      {!open ? null : (
        <>
          {state.items.map((item) => (
            <ReadyRow
              key={`${item.environmentId}:${item.threadId}`}
              {...props.placeOf(item.environmentId)}
              item={item}
              onChanged={() => void load()}
            />
          ))}
          {state.loading ? (
            <Text className="px-5 py-3 text-sm text-foreground-muted">{gt`Loading…`}</Text>
          ) : state.failed ? (
            <View className="gap-2 px-5 py-3">
              <Text className="text-sm text-danger-foreground">{gt`Couldn't read the list`}</Text>
              <Button size="compact" label={gt`Retry`} onPress={() => void load()} />
            </View>
          ) : null}
        </>
      )}
    </View>
  );
}

function NeedsYouList() {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const registry = use(RegistryContext);
  const retryEnvironment = useRetryEnvironment();
  const { environments, isReady } = useEnvironments();
  const view = useAtomValue(questionInboxAtom);
  if (isReady && environments.length === 0) {
    return (
      <EmptyState
        variant="plain"
        title={gt`No environment connected`}
        detail={gt`Connect an environment to see what needs you.`}
      />
    );
  }

  const placeOf = (environmentId: EnvironmentId): RowPlace => {
    const environment = environments.find((entry) => entry.environmentId === environmentId);
    return {
      environmentId,
      environmentLabel: environments.length > 1 ? (environment?.label ?? null) : null,
      connected: environment?.connection.phase === "connected",
    };
  };

  const { problems, loading, nothingWaiting } = screenNotices(
    view,
    environments.map((environment) => ({
      environmentId: environment.environmentId,
      label: environment.label,
      phase: environment.connection.phase,
      enabled: environment.entry.enabled !== false,
    })),
    isReady,
  );

  const retry = (environmentId: EnvironmentId) => {
    if (!placeOf(environmentId).connected) void retryEnvironment(environmentId);
    registry.refresh(questionInboxEnvironment.stateAtomFamily({ environmentId, input: {} }));
  };

  const { questions, parked, ready, notCounted, lastRefusal } = view.inbox;
  const problemWords: Record<EnvironmentProblem, string> = {
    offline: gt`Offline`,
    "needs-update": gt`${{ product: "RuCode" }} needs an update`,
    "read-failed": gt`Couldn't read the list`,
    "dp-missing": gt`dispatch is not installed`,
    "dp-too-old": gt`dispatch needs an update`,
  };
  return (
    <ScreenScrollView
      contentInsetAdjustmentBehavior="automatic"
      contentContainerStyle={{ paddingBottom: insets.bottom + 24 }}
    >
      {problems.map((problem) => (
        <View key={problem.environmentId} className="flex-row items-center gap-3 px-5 py-2">
          <Text className="min-w-0 flex-1 text-sm text-warning-foreground">
            {`${problem.label}: ${problemWords[problem.problem]}`}
          </Text>
          {problem.retry ? (
            <Button size="compact" label={gt`Retry`} onPress={() => retry(problem.environmentId)} />
          ) : null}
        </View>
      ))}
      {lastRefusal === null ? null : (
        <Text className="px-5 py-2 text-sm text-danger-foreground">{lastRefusal.detail}</Text>
      )}
      {loading ? (
        <Text className="px-5 py-3 text-sm text-foreground-muted">{gt`Loading…`}</Text>
      ) : null}
      {questions.length > 0 ? (
        <>
          <SectionTitle title={gt`Needs you`} />
          {questions.map((item) => (
            <QuestionRow
              key={`${item.environmentId}:${item.id}`}
              {...placeOf(item.environmentId)}
              item={item}
            />
          ))}
        </>
      ) : nothingWaiting ? (
        <Text className="px-5 py-6 text-center text-sm text-foreground-muted">
          {gt`Nothing needs you`}
        </Text>
      ) : null}
      {parked.length > 0 ? (
        <>
          <SectionTitle title={gt`Ran out of time`} />
          {parked.map((item) => (
            <QuestionRow
              key={`${item.environmentId}:${item.id}`}
              {...placeOf(item.environmentId)}
              item={item}
            />
          ))}
        </>
      ) : null}
      {notCounted.coordinator + notCounted.agents === 0 ? null : (
        <Text className="px-5 py-2 text-xs text-foreground-muted">
          {[
            notCounted.coordinator > 0
              ? gt`Coordinator: ${{ count: notCounted.coordinator }}`
              : null,
            notCounted.agents > 0 ? gt`Agents: ${{ count: notCounted.agents }}` : null,
          ]
            .filter(Boolean)
            .join(" · ")}
        </Text>
      )}
      {ready.length > 0 ? (
        <>
          <SectionTitle title={gt`Ready to try`} />
          {ready.map((item) => (
            <ReadyRow
              key={`${item.environmentId}:${item.threadId}`}
              {...placeOf(item.environmentId)}
              item={item}
            />
          ))}
        </>
      ) : null}
      <OlderReady placeOf={placeOf} />
    </ScreenScrollView>
  );
}

/** Every question waiting on the user, beside what is ready to try. */
export function NeedsYouRouteScreen() {
  const navigation = useNavigation();
  const gt = useGT();
  return (
    <View className="flex-1 bg-screen">
      <AppBar
        title={gt`Needs you`}
        onBack={() => {
          if (navigation.canGoBack()) navigation.goBack();
        }}
      />
      <NeedsYouList />
    </View>
  );
}
