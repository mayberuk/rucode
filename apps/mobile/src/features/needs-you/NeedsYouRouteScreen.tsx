import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { olderAfterRead } from "@t3tools/client-runtime/state/question-inbox-view";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ReadyToTryItem } from "@t3tools/contracts/questionInbox";
import { useNavigation } from "@react-navigation/native";
import { useGT, useMessages } from "gt-react-native";
import { Fragment, type ReactNode, use, useRef, useState } from "react";
import { Pressable, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppBar } from "../../components/ui/AppBar";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { EmptyState } from "../../components/ui/EmptyState";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { Toast } from "../../components/ui/Toast";
import { useNowMinuteMs } from "../../lib/clock";
import { useEnvironments } from "../../state/environments";
import { questionInboxAtom, questionInboxEnvironment } from "../../state/questionInbox";
import { useAtomCommand } from "../../state/use-atom-command";
import { useRetryEnvironment } from "../connection/useRetryEnvironment";
import {
  notCountedLine,
  openReady,
  pageSections,
  problemLine,
  readyKey,
  screenNotices,
} from "./needsYou.logic";
import { QuestionRow, ReadyRow, type RowNotice, type RowPlace } from "./NeedsYouRows";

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

function Fold(props: {
  readonly label: string;
  readonly onOpen?: () => void;
  readonly children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  return (
    <View>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        className="flex-row items-center gap-1 px-5 py-4 active:opacity-60"
        onPress={() => {
          setOpen(!open);
          if (!open) props.onOpen?.();
        }}
      >
        <SymbolView
          name={open ? "chevron.down" : "chevron.right"}
          size={12}
          tintColorClassName="accent-foreground-muted"
          type="monochrome"
        />
        <Text className="font-t3-medium text-xs text-foreground-muted">{props.label}</Text>
      </Pressable>
      {open ? props.children : null}
    </View>
  );
}

/** The folded entries, read only when opened: the live list leaves them out. */
function OlderReady(props: {
  readonly placeOf: (environmentId: EnvironmentId) => RowPlace;
  readonly onNotice: (notice: RowNotice) => void;
}) {
  const gt = useGT();
  const total = useAtomValue(questionInboxAtom, (view) => view.inbox.olderTotal);
  const environmentIds = useAtomValue(questionInboxAtom, (view) => view.withOlder);
  const readOlder = useAtomCommand(questionInboxEnvironment.readyOlder, {
    label: "ready to try older",
    reportFailure: false,
  });
  const [state, setState] = useState<{
    readonly loading: boolean;
    readonly failed: boolean;
    readonly items: ReadonlyArray<ReadyToTryItem & { readonly environmentId: EnvironmentId }>;
  }>({ loading: false, failed: false, items: [] });
  const load = async () => {
    setState((current) => ({ ...current, loading: true, failed: false }));
    const reads = await Promise.all(
      environmentIds.map(async (environmentId) => {
        const result = await readOlder({ environmentId, input: {} });
        return { environmentId, items: result._tag === "Success" ? result.value.items : null };
      }),
    );
    setState(({ items }) => ({
      loading: false,
      failed: reads.some((read) => read.items === null),
      items: olderAfterRead(items, reads),
    }));
  };
  if (total === 0) return null;
  return (
    <Fold label={`${gt`Older`} ${total}`} onOpen={() => void load()}>
      {state.items.map((item) => (
        <ReadyRow
          key={readyKey(item)}
          {...props.placeOf(item.environmentId)}
          item={item}
          onNotice={props.onNotice}
          older
        />
      ))}
      {state.loading ? (
        <Text className="px-5 py-3 text-sm text-foreground-muted">{gt`Loading…`}</Text>
      ) : state.failed ? (
        <View className="gap-2 px-5 py-3">
          <Text className="text-sm text-danger-foreground">
            {gt`Couldn't read the older entries`}
          </Text>
          <Button size="compact" label={gt`Retry`} onPress={() => void load()} />
        </View>
      ) : null}
    </Fold>
  );
}

const NOTICE_MS = 5_000;

function useNotice() {
  const [notice, setNotice] = useState<(RowNotice & { readonly id: number }) | null>(null);
  const last = useRef<{ id: number; expiry?: ReturnType<typeof setTimeout> }>({ id: 0 });
  const dismiss = (id: number) => setNotice((shown) => (shown?.id === id ? null : shown));
  const show = (next: RowNotice) => {
    const id = last.current.id + 1;
    clearTimeout(last.current.expiry);
    last.current = { id, expiry: setTimeout(() => dismiss(id), NOTICE_MS) };
    setNotice({ ...next, id });
  };
  return { notice, show, dismiss };
}

function NeedsYouList() {
  const gt = useGT();
  const m = useMessages();
  const insets = useSafeAreaInsets();
  const registry = use(RegistryContext);
  const retryEnvironment = useRetryEnvironment();
  const { environments, isReady } = useEnvironments();
  const view = useAtomValue(questionInboxAtom);
  const now = useNowMinuteMs();
  const { notice, show, dismiss } = useNotice();
  const several = environments.filter(({ entry }) => entry.enabled !== false).length > 1;
  const placeOf = (environmentId: EnvironmentId): RowPlace => {
    const environment = environments.find((entry) => entry.environmentId === environmentId);
    return {
      environmentId,
      environmentLabel: several ? (environment?.label ?? null) : null,
      connected: environment?.connection.phase === "connected",
    };
  };

  const notices = screenNotices(
    view,
    environments.map((environment) => ({
      environmentId: environment.environmentId,
      label: environment.label,
      phase: environment.connection.phase,
      enabled: environment.entry.enabled !== false,
    })),
    isReady,
  );

  if (notices.noEnvironment) {
    return (
      <EmptyState
        variant="plain"
        title={gt`No environment connected`}
        detail={gt`Connect an environment to see what needs you.`}
      />
    );
  }

  const retry = (environmentId: EnvironmentId) => {
    if (!placeOf(environmentId).connected) void retryEnvironment(environmentId);
    registry.refresh(questionInboxEnvironment.stateAtomFamily({ environmentId, input: {} }));
  };

  const { questions, parked, readyCount, notCounted, lastRefusal } = view.inbox;
  const questionRows = (items: typeof questions) =>
    items.map((item) => (
      <QuestionRow
        key={`${item.environmentId}:${item.id}`}
        {...placeOf(item.environmentId)}
        item={item}
        now={now}
      />
    ));
  const section = (name: ReturnType<typeof pageSections>[number]) => {
    switch (name) {
      case "loading":
        return <Text className="px-5 py-3 text-sm text-foreground-muted">{gt`Loading…`}</Text>;
      case "refusal":
        return (
          <Text className="px-5 py-2 text-sm text-danger-foreground">{lastRefusal?.detail}</Text>
        );
      case "questions":
        return questionRows(questions);
      case "nothing":
        return <Text className="px-5 py-6 text-sm text-foreground">{gt`Nothing needs you`}</Text>;
      case "parked":
        return (
          <Fold label={`${gt`Ran out of time`} ${parked.length}`}>{questionRows(parked)}</Fold>
        );
      case "ready":
        return (
          <>
            <SectionTitle title={`${gt`Ready to try`} ${readyCount}`} />
            {openReady(view).map((item) => (
              <ReadyRow
                key={readyKey(item)}
                {...placeOf(item.environmentId)}
                item={item}
                onNotice={show}
              />
            ))}
            <OlderReady placeOf={placeOf} onNotice={show} />
          </>
        );
      case "not-counted":
        return (
          <Text className="px-5 pt-8 text-xs text-foreground-muted">
            {notCountedLine(notCounted, m)}
          </Text>
        );
    }
  };
  return (
    <>
      <ScreenScrollView
        contentInsetAdjustmentBehavior="automatic"
        contentContainerStyle={{ paddingBottom: insets.bottom + 24 }}
      >
        {notices.problems.map((problem) => (
          <View key={problem.environmentId} className="flex-row items-center gap-3 px-5 py-2">
            <Text className="min-w-0 flex-1 text-sm text-warning-foreground">
              {problemLine(problem, { now, several }, m)}
            </Text>
            {problem.retry ? (
              <Button
                size="compact"
                label={gt`Retry`}
                onPress={() => retry(problem.environmentId)}
              />
            ) : null}
          </View>
        ))}
        {pageSections(view, notices).map((name) => (
          <Fragment key={name}>{section(name)}</Fragment>
        ))}
      </ScreenScrollView>
      {notice === null ? null : (
        <View
          key={notice.id}
          className="absolute inset-x-4"
          pointerEvents="box-none"
          style={{ bottom: insets.bottom + 12 }}
        >
          <Toast
            message={notice.message}
            description={notice.description}
            tone={notice.onUndo ? "success" : "danger"}
            action={
              notice.onUndo && {
                label: gt`Undo`,
                onPress: () => {
                  dismiss(notice.id);
                  notice.onUndo?.();
                },
              }
            }
            dismissMode="swipe"
            onDismiss={() => dismiss(notice.id)}
          />
        </View>
      )}
    </>
  );
}

/** Every question waiting on the user, beside what is ready to try. */
export function NeedsYouRouteScreen() {
  const navigation = useNavigation();
  const gt = useGT();
  const count = useAtomValue(questionInboxAtom, (view) =>
    view.hasList ? view.inbox.needsYou : null,
  );
  return (
    <View className="flex-1 bg-screen">
      <AppBar
        title={count === null ? gt`Needs you` : `${gt`Needs you`} ${count}`}
        onBack={() => {
          if (navigation.canGoBack()) navigation.goBack();
        }}
      />
      <NeedsYouList />
    </View>
  );
}
