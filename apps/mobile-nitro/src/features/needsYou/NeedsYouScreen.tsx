import { useAtomValue } from "@effect/atom-react";
import { toServerClock } from "@t3tools/client-runtime/clock";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  type ListedQuestion,
  olderAfterRead,
  undoSecondsLeft,
} from "@t3tools/client-runtime/state/question-inbox-view";
import {
  runAtomCommand,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import * as ThreadUndo from "@t3tools/client-runtime/state/thread-undo";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ReadyToTryItem } from "@t3tools/contracts/questionInbox";
import { msg } from "gt-i18n";
import { Fragment, type ReactNode, useRef, useState } from "react";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { m as mNow, useLocale, useMessages } from "../../i18n/messages.ts";
import { useSecondClock } from "../../lib/useSecondClock.ts";
import { selectSplitDetail, useSplitRole } from "../../navigation/splitView.ts";
import { t3Platform } from "../../platform/native.ts";
import type { DetailRoutes } from "../../routes.ts";
import { questionInboxAtom, questionInboxEnvironment } from "../../state/questionInbox.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { useEnvironmentScopeDenied } from "../../state/server.ts";
import { workspaceConnections } from "../../state/threadList.ts";
import {
  environmentProjects,
  environmentThreadShells,
  threadEnvironment,
} from "../../state/threads.ts";
import { useListBottomPadding } from "../../ui/bottomInsets.ts";
import { Button } from "../../ui/Button.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { MenuOverlay } from "../../ui/MenuButton.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { showAlert, showToast } from "../../ui/uikit.ts";
import { ListMessage } from "../forge/ForgeUI.tsx";
import { reconnectEnvironment } from "../settings/environmentActions.ts";
import {
  askedLine,
  earlierLead,
  failureDetail,
  heldAnswer,
  IDLE,
  installedLine,
  isRecording,
  listShowsLabels,
  liveRequest,
  needsYouLabel,
  notCountedLine,
  openReady,
  pageSections,
  problemLine,
  readyKey,
  rowRefusal,
  type RowRequest,
  screenNotices,
  showsSettled,
  timeLeftLine,
  unreadLines,
  webLink,
} from "./needsYouRows.ts";

const ROW = { gap: 8, paddingLeft: 20, paddingRight: 20, paddingTop: 16, paddingBottom: 16 };
const LINE = { paddingLeft: 20, paddingRight: 20, paddingTop: 10, paddingBottom: 10 };
const WRAP = { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 } as const;
const NOTICE_MS = 5_000;

const wholeMinute = (nowMs: number) => Math.floor(nowMs / 60_000) * 60_000;

function Body(props: {
  readonly children: string;
  readonly size?: number;
  readonly color?: string;
  readonly medium?: boolean;
}) {
  const theme = useTheme();
  return (
    <Text
      fontSize={props.size ?? 12}
      fontWeight={props.medium === true ? "medium" : "regular"}
      color={props.color ?? theme.muted}
      numberOfLines={0}
      layout={{ flexShrink: 1 }}
    >
      {props.children}
    </Text>
  );
}

function TextLink(props: {
  readonly title: string;
  readonly color?: string;
  readonly onPress: () => void;
}) {
  const theme = useTheme();
  return (
    <Pressable onPress={props.onPress} layout={{ flexShrink: 1, alignSelf: "flex-start" }}>
      <Body color={props.color ?? theme.primaryText}>{props.title}</Body>
    </Pressable>
  );
}

function Divider() {
  const theme = useTheme();
  return <View layout={{ height: 1 }} style={{ background: theme.borderSubtle }} />;
}

function Label(props: {
  readonly icon: string;
  readonly word: string;
  readonly count: number;
  readonly color: string;
}) {
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const splitRole = useSplitRole();
  return (
    <Pressable
      onPress={() => selectSplitDetail<DetailRoutes, "NeedsYou">(navigation, splitRole, "NeedsYou")}
      layout={{ flexDirection: "row", alignItems: "center", gap: 4, minHeight: 24 }}
    >
      <Icon name={props.icon} size={13} color={props.color} />
      <Text fontSize={12} fontWeight="bold" color={props.color}>
        {props.count > 0 ? `${props.word} ${props.count}` : props.word}
      </Text>
    </Pressable>
  );
}

/** The two labels that open the screen. */
export function NeedsYouLabels() {
  const theme = useTheme();
  const m = useMessages();
  const needsYou = useAtomValue(questionInboxAtom, needsYouLabel);
  const ready = useAtomValue(questionInboxAtom, (view) => view.inbox.readyCount);
  if (needsYou === null && ready === 0) return null;
  return (
    <View layout={{ ...WRAP, gap: 16 }}>
      {needsYou !== null ? (
        <Label
          icon="questionmark.circle.fill"
          word={m(msg("Needs you"))}
          count={needsYou}
          color={theme.warningForeground}
        />
      ) : null}
      {ready > 0 ? (
        <Label
          icon="checkmark.circle"
          word={m(msg("Ready to try"))}
          count={ready}
          color={theme.muted}
        />
      ) : null}
    </View>
  );
}

/** Whether the thread list has no Chief row to carry the labels and must show them itself. */
export const useListShowsLabels = (
  rows: ReadonlyArray<{ readonly environmentId: EnvironmentId; readonly id: ThreadId }>,
) => useAtomValue(questionInboxAtom, (view) => listShowsLabels(view, rows));

function useOpenThread(environmentId: EnvironmentId) {
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const splitRole = useSplitRole();
  return (threadId: ThreadId) => {
    const shell = appAtomRegistry.get(
      environmentThreadShells.threadShellAtom({ environmentId, threadId }),
    );
    const project = appAtomRegistry
      .get(environmentProjects.projectsAtom)
      .find((entry) => entry.environmentId === environmentId && entry.id === shell?.projectId);
    selectSplitDetail<DetailRoutes, "Thread">(navigation, splitRole, "Thread", {
      environmentId,
      threadId,
      title: shell?.title ?? "",
      subtitle: project?.title ?? "",
    });
  };
}

interface RowPlace {
  readonly environmentId: EnvironmentId;
  /** Null while there is only one environment to tell apart. */
  readonly environmentLabel: string | null;
  readonly connected: boolean;
}

function QuestionRow(props: RowPlace & { readonly item: ListedQuestion; readonly now: number }) {
  const { item, environmentId } = props;
  const theme = useTheme();
  const m = useMessages();
  const locale = useLocale();
  const openThread = useOpenThread(environmentId);
  // The list can arrive before the host says what this client may do. The buttons stay until it
  // refuses, and a press made before then waits for its word.
  const readOnly = useEnvironmentScopeDenied(environmentId, AuthOrchestrationOperateScope);
  const [lastRequest, setRequest] = useState<RowRequest>(IDLE);
  const request = liveRequest(lastRequest, item);
  if (request !== lastRequest) setRequest(request);
  // Taken in the handler: a second tap can land before the disabled state renders.
  const acting = useRef(false);
  const send = async (run: () => Promise<AtomCommandResult<unknown, unknown>>, undoing = false) => {
    if (acting.current) return;
    acting.current = true;
    setRequest({ kind: "sending", undoing });
    const result = await run();
    acting.current = false;
    if (result._tag === "Success") {
      setRequest({ kind: "sent", undoing, before: item });
      return;
    }
    console.warn("[needs-you] question action failed", { questionId: item.id });
    setRequest({
      kind: "refused",
      undoing,
      before: item,
      error: squashAtomCommandFailure(result),
    });
  };
  const { pending, earlier, threads } = item;
  const secondsLeft = useSecondClock(pending !== null, (nowMs) =>
    pending === null ? 0 : undoSecondsLeft(pending.until, toServerClock(environmentId, nowMs)),
  );
  const held = pending === null ? null : heldAnswer(pending.label, secondsLeft, m);
  const recording = isRecording(request, item);
  const disabled =
    recording || request.kind === "sending" || request.kind === "sent" || !props.connected;
  const refusal = rowRefusal(request, item, m);
  const refusalThread = refusal?.threadId ?? null;
  const target = { environmentId, input: { id: item.id } };
  const quiet = { reportFailure: false };
  const asked = item.threadCount > 0 ? askedLine(item.threadCount, m) : null;
  const facts: ReadonlyArray<ReactNode> = [
    item.initiative,
    asked !== null && threads.length > 0 ? (
      <View>
        <Body color={theme.primaryText}>{asked}</Body>
        <MenuOverlay
          accessibilityTitle={asked}
          items={threads.map(({ threadId, title }) => ({
            id: threadId,
            title,
            group: "",
            on: false,
          }))}
          onSelect={(id) => {
            const thread = threads.find(({ threadId }) => threadId === id);
            if (thread) openThread(thread.threadId);
          }}
        />
      </View>
    ) : (
      asked
    ),
    timeLeftLine(item.endsAt, props.now, m),
    item.estimateUsd === null ? null : `$${item.estimateUsd}`,
    props.environmentLabel,
  ].filter(Boolean);
  return (
    <View>
      <View layout={ROW}>
        <Body size={15} color={theme.foreground}>
          {item.question}
        </Body>
        <View layout={{ ...WRAP, gap: 6 }}>
          {facts.map((fact, index) => (
            // The list is rebuilt whole from fixed positions.
            // oxlint-disable-next-line react/no-array-index-key
            <Fragment key={index}>
              {index > 0 ? <Body>·</Body> : null}
              {typeof fact === "string" ? <Body>{fact}</Body> : fact}
            </Fragment>
          ))}
        </View>
        {earlier === null ? null : (
          <View layout={{ ...WRAP, gap: 4 }}>
            <Body>{earlierLead(earlier.at, locale, m)}</Body>
            <TextLink title={`“${earlier.quote}”`} onPress={() => openThread(earlier.threadId)} />
          </View>
        )}
        {held !== null ? (
          <View layout={{ ...WRAP, gap: 12 }}>
            <Body size={14} color={theme.foreground}>
              {held.line}
            </Body>
            {held.undo !== null && !readOnly ? (
              <Button
                compact
                label={held.undo}
                disabled={disabled}
                onPress={() =>
                  void send(
                    () =>
                      runAtomCommand(appAtomRegistry, questionInboxEnvironment.undo, target, quiet),
                    true,
                  )
                }
              />
            ) : null}
          </View>
        ) : !readOnly ? (
          <>
            <View layout={WRAP}>
              {item.options.map((option) => (
                <View key={option.key} layout={{ flexGrow: 1, maxWidth: "100%" }}>
                  <Button
                    compact
                    fullWidth
                    label={option.label}
                    disabled={disabled}
                    onPress={() =>
                      void send(() =>
                        runAtomCommand(
                          appAtomRegistry,
                          questionInboxEnvironment.answer,
                          { environmentId, input: { id: item.id, optionKey: option.key } },
                          quiet,
                        ),
                      )
                    }
                  />
                </View>
              ))}
            </View>
            {item.cannotClose ? null : (
              <Button
                compact
                tone="text"
                label={m(msg("Not needed"))}
                disabled={disabled}
                onPress={() =>
                  void send(() =>
                    runAtomCommand(
                      appAtomRegistry,
                      questionInboxEnvironment.notNeeded,
                      target,
                      quiet,
                    ),
                  )
                }
              />
            )}
          </>
        ) : null}
        {recording ? <Body>{m(msg("Recording"))}</Body> : null}
        {refusal === null ? null : refusalThread === null ? (
          <Body color={theme.danger}>{refusal.text}</Body>
        ) : (
          <TextLink
            color={theme.danger}
            title={refusal.text}
            onPress={() => openThread(refusalThread)}
          />
        )}
      </View>
      <Divider />
    </View>
  );
}

const alertFailure = (title: string, detail = "") =>
  void showAlert(title, detail, [{ title: mNow(msg("OK")) }]);

function showMarkedDone(message: string, undoTitle: string, onUndo: () => void) {
  let hide = () => {};
  const expiry = setTimeout(() => hide(), NOTICE_MS);
  hide = showToast({
    message,
    actionTitle: undoTitle,
    onAction: () => {
      clearTimeout(expiry);
      onUndo();
    },
    onDismiss: () => clearTimeout(expiry),
  });
}

function ReadyRow(props: RowPlace & { readonly item: ReadyToTryItem; readonly older?: boolean }) {
  const { item, environmentId } = props;
  const { threadId } = item;
  const theme = useTheme();
  const m = useMessages();
  const openThread = useOpenThread(environmentId);
  const thread = useAtomValue(environmentThreadShells.threadShellAtom({ environmentId, threadId }));
  const permitted = useAtomValue(questionInboxEnvironment.readyDone.permissionAtom(environmentId));
  const [sending, setSending] = useState(false);
  const input = { environmentId, input: { threadId } };
  const quiet = { reportFailure: false };
  const report = (result: AtomCommandResult<unknown, unknown>, title: string) => {
    if (result._tag === "Success") return true;
    console.warn("[needs-you] ready action failed", { threadId });
    alertFailure(title, failureDetail(squashAtomCommandFailure(result), m));
    return false;
  };
  const done = async () => {
    setSending(true);
    const result = await runAtomCommand(
      appAtomRegistry,
      questionInboxEnvironment.readyDone,
      input,
      quiet,
    );
    setSending(false);
    if (!report(result, m(msg("Couldn't mark it done")))) return;
    showMarkedDone(m(msg("Marked done")), m(msg("Undo")), () => {
      void runAtomCommand(
        appAtomRegistry,
        questionInboxEnvironment.readyUndoDone,
        input,
        quiet,
      ).then((undone) => report(undone, m(msg("Couldn't undo Done"))));
    });
  };
  const undoSettled = async () => {
    ThreadUndo.invalidate("settle", scopedThreadKey({ environmentId, threadId }));
    // Reason "user" keeps the thread active until real activity, so it does not settle again.
    const result = await runAtomCommand(
      appAtomRegistry,
      threadEnvironment.unsettle,
      { environmentId, input: { threadId, reason: "user" } },
      quiet,
    );
    report(result, m(msg("Couldn't unsettle the thread")));
  };
  const link = webLink(item.link);
  return (
    <View>
      <View layout={{ ...ROW, gap: 6 }}>
        <Body size={15} medium color={theme.foreground}>
          {item.what ?? item.threadTitle}
        </Body>
        {item.how ? (
          <Body size={14} color={theme.foreground}>
            {item.how}
          </Body>
        ) : null}
        {link === null ? null : (
          <TextLink
            title={link}
            onPress={() =>
              void t3Platform()
                .openURL(link)
                .then((opened) => {
                  if (!opened) alertFailure(m(msg("Could not open the link")));
                })
            }
          />
        )}
        {item.installedOn.map((copy) => (
          <Body key={`${copy.place}:${copy.item}`}>{installedLine(copy, m)}</Body>
        ))}
        {unreadLines(item, m).map((line) => (
          <Body key={line}>{line}</Body>
        ))}
        {props.environmentLabel === null ? null : <Body>{props.environmentLabel}</Body>}
        {showsSettled(item, thread) ? (
          <View layout={WRAP}>
            <Body>{m(msg({ context: "thread state" })`Settled`)}</Body>
            {permitted ? (
              <Button
                compact
                tone="text"
                label={m(msg("Undo"))}
                disabled={!props.connected}
                onPress={() => void undoSettled()}
              />
            ) : null}
          </View>
        ) : null}
        <View layout={WRAP}>
          <Button compact label={m(msg("Open thread"))} onPress={() => openThread(threadId)} />
          {permitted && props.older !== true ? (
            <Button
              compact
              tone="text"
              label={m(msg("Done"))}
              disabled={sending || !props.connected}
              onPress={() => void done()}
            />
          ) : null}
        </View>
      </View>
      <Divider />
    </View>
  );
}

function Fold(props: {
  readonly label: string;
  readonly onOpen?: () => void;
  readonly children: ReactNode;
}) {
  const theme = useTheme();
  const [open, setOpen] = useState(false);
  return (
    <View>
      <Pressable
        onPress={() => {
          setOpen(!open);
          if (!open) props.onOpen?.();
        }}
        layout={{ ...LINE, flexDirection: "row", alignItems: "center", gap: 4, minHeight: 44 }}
      >
        <Icon name={open ? "chevron.down" : "chevron.right"} size={12} color={theme.muted} />
        <Body medium>{props.label}</Body>
      </Pressable>
      {open ? props.children : null}
    </View>
  );
}

/** The folded entries, read only when opened: the live list leaves them out. */
function OlderReady(props: { readonly placeOf: (environmentId: EnvironmentId) => RowPlace }) {
  const theme = useTheme();
  const m = useMessages();
  const total = useAtomValue(questionInboxAtom, (view) => view.inbox.olderTotal);
  const environmentIds = useAtomValue(questionInboxAtom, (view) => view.withOlder);
  const [state, setState] = useState<{
    readonly loading: boolean;
    readonly failed: boolean;
    readonly items: ReadonlyArray<ReadyToTryItem & { readonly environmentId: EnvironmentId }>;
  }>({ loading: false, failed: false, items: [] });
  const load = async () => {
    setState((current) => ({ ...current, loading: true, failed: false }));
    const reads = await Promise.all(
      environmentIds.map(async (environmentId) => {
        const result = await runAtomCommand(
          appAtomRegistry,
          questionInboxEnvironment.readyOlder,
          { environmentId, input: {} },
          { reportFailure: false },
        );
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
    <Fold label={`${m(msg("Older"))} ${total}`} onOpen={() => void load()}>
      {state.items.map((item) => (
        <ReadyRow key={readyKey(item)} {...props.placeOf(item.environmentId)} item={item} older />
      ))}
      {state.loading ? (
        <View layout={LINE}>
          <Body size={14}>{m(msg("Loading…"))}</Body>
        </View>
      ) : state.failed ? (
        <View layout={{ ...LINE, gap: 8 }}>
          <Body size={14} color={theme.danger}>
            {m(msg("Couldn't read the older entries"))}
          </Body>
          <Button compact label={m(msg("Retry"))} onPress={() => void load()} />
        </View>
      ) : null}
    </Fold>
  );
}

function NeedsYouList() {
  const theme = useTheme();
  const m = useMessages();
  const listBottomPadding = useListBottomPadding(24);
  const environments = useAtomValue(workspaceConnections.environmentsAtom);
  const isReady = useAtomValue(workspaceConnections.isReadyAtom);
  const view = useAtomValue(questionInboxAtom);
  const now = useSecondClock(true, wholeMinute);
  const several = environments.filter((environment) => environment.isEnabled).length > 1;
  const placeOf = (environmentId: EnvironmentId): RowPlace => {
    const environment = environments.find((entry) => entry.environmentId === environmentId);
    return {
      environmentId,
      environmentLabel: several ? (environment?.environmentLabel ?? null) : null,
      connected: environment?.connectionState === "connected",
    };
  };
  const notices = screenNotices(
    view,
    environments.map((environment) => ({
      environmentId: environment.environmentId,
      label: environment.environmentLabel,
      phase: environment.connectionState,
      enabled: environment.isEnabled,
    })),
    isReady,
  );

  if (notices.noEnvironment) {
    return (
      <ListMessage
        icon="questionmark.circle.fill"
        title={m(msg("No environment connected"))}
        detail={m(msg("Connect an environment to see what needs you."))}
      />
    );
  }

  const retry = (environmentId: EnvironmentId) => {
    if (!placeOf(environmentId).connected) reconnectEnvironment(environmentId);
    appAtomRegistry.refresh(questionInboxEnvironment.stateAtomFamily({ environmentId, input: {} }));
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
        return (
          <View layout={LINE}>
            <Body size={14}>{m(msg("Loading…"))}</Body>
          </View>
        );
      case "refusal":
        return (
          <View layout={LINE}>
            <Body size={14} color={theme.danger}>
              {lastRefusal?.detail ?? ""}
            </Body>
          </View>
        );
      case "questions":
        return questionRows(questions);
      case "nothing":
        return (
          <View layout={{ ...LINE, paddingTop: 24, paddingBottom: 24 }}>
            <Body size={14} color={theme.foreground}>
              {m(msg("Nothing needs you"))}
            </Body>
          </View>
        );
      case "parked":
        return (
          <Fold label={`${m(msg("Ran out of time"))} ${parked.length}`}>
            {questionRows(parked)}
          </Fold>
        );
      case "ready":
        return (
          <View>
            <View layout={{ ...LINE, paddingTop: 16, paddingBottom: 4 }}>
              <Body medium>{`${m(msg("Ready to try"))} ${readyCount}`}</Body>
            </View>
            {openReady(view).map((item) => (
              <ReadyRow key={readyKey(item)} {...placeOf(item.environmentId)} item={item} />
            ))}
            <OlderReady placeOf={placeOf} />
          </View>
        );
      case "not-counted":
        return (
          <View layout={{ ...LINE, paddingTop: 32 }}>
            <Body>{notCountedLine(notCounted, m)}</Body>
          </View>
        );
    }
  };
  return (
    <ScrollPage gap={0} paddingBottom={listBottomPadding}>
      {notices.problems.map((problem) => (
        <View
          key={problem.environmentId}
          layout={{ ...LINE, flexDirection: "row", alignItems: "center", gap: 12 }}
        >
          <View layout={{ flex: 1 }}>
            <Body size={14} color={theme.warningForeground}>
              {problemLine(problem, { now, several }, m)}
            </Body>
          </View>
          {problem.retry ? (
            <Button compact label={m(msg("Retry"))} onPress={() => retry(problem.environmentId)} />
          ) : null}
        </View>
      ))}
      {pageSections(view, notices).map((name) => (
        <View key={name}>{section(name)}</View>
      ))}
    </ScrollPage>
  );
}

/** Every question waiting on the user, beside what is ready to try. */
export function NeedsYouScreen() {
  const theme = useTheme();
  const m = useMessages();
  const count = useAtomValue(questionInboxAtom, (view) =>
    view.hasList ? view.inbox.needsYou : null,
  );
  const title = m(msg("Needs you"));
  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <NavigationBar title={{ text: count === null ? title : `${title} ${count}` }} />
      <NeedsYouList />
    </View>
  );
}
