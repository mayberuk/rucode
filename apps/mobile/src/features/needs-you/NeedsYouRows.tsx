import { useAtomValue } from "@effect/atom-react";
import { toServerClock } from "@t3tools/client-runtime/clock";
import { undoSecondsLeft } from "@t3tools/client-runtime/state/question-inbox-view";
import {
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import * as ThreadUndo from "@t3tools/client-runtime/state/thread-undo";
import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type QuestionInboxItem,
  type ReadyToTryItem,
  type ThreadId,
} from "@t3tools/contracts";
import { StackActions, useNavigation } from "@react-navigation/native";
import { useGT, useLocale, useMessages } from "gt-react-native";
import { Fragment, type ReactNode, useRef, useState } from "react";
import { Pressable, View } from "react-native";

import { SymbolView, type AppSymbolName } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { Menu } from "../../components/ui/Menu";
import { cn } from "../../lib/cn";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { useThreadShell } from "../../state/entities";
import { questionInboxAtom, questionInboxEnvironment } from "../../state/questionInbox";
import { useEnvironmentScopeDenied } from "../../state/session";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { requestThreadMessageJump } from "../threads/threadMessageJump";
import { useVisibleSecondClock } from "../threads/use-visible-second-clock";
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
  readyLabel,
  needsYouSpoken,
  nightWord,
  rowRefusal,
  type RowRequest,
  showsSettled,
  timeLeftLine,
  unreadLines,
  webLink,
} from "./needsYou.logic";

function Label(props: {
  readonly icon: AppSymbolName;
  readonly word: string;
  readonly spoken: string;
  readonly count: number;
  readonly textClassName: string;
  readonly iconClassName: string;
}) {
  const navigation = useNavigation();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={props.spoken}
      className="flex-row items-center gap-1 active:opacity-60"
      hitSlop={8}
      onPress={() => navigation.navigate("NeedsYou")}
    >
      <SymbolView
        name={props.icon}
        size={13}
        tintColorClassName={props.iconClassName}
        type="monochrome"
      />
      <Text className={cn("text-xs font-t3-bold", props.textClassName)}>
        {props.count > 0 ? `${props.word} ${props.count}` : props.word}
      </Text>
    </Pressable>
  );
}

/** The two labels that open the screen. */
export function NeedsYouLabels() {
  const gt = useGT();
  const m = useMessages();
  const needsYou = useAtomValue(questionInboxAtom, needsYouLabel);
  const ready = useAtomValue(questionInboxAtom, readyLabel);
  if (needsYou === null && ready === null) return null;
  return (
    <View className="flex-row flex-wrap items-center gap-4">
      {needsYou !== null ? (
        <Label
          icon="questionmark.circle.fill"
          word={gt`Needs you`}
          spoken={needsYouSpoken(needsYou, m)}
          count={needsYou}
          textClassName="text-warning-foreground"
          iconClassName="accent-warning-foreground"
        />
      ) : null}
      {ready !== null ? (
        <Label
          icon="checkmark.circle"
          word={gt`Ready to try`}
          spoken={ready > 0 ? `${gt`Ready to try`}, ${ready}` : gt`Ready to try`}
          count={ready}
          textClassName="text-foreground-muted"
          iconClassName="accent-foreground-muted"
        />
      ) : null}
    </View>
  );
}

/** The labels for the top of a thread list that has no Chief row to carry them, otherwise null. */
export function useNeedsYouListLine(
  className: string,
  rows: ReadonlyArray<{ readonly environmentId: EnvironmentId; readonly id: ThreadId }>,
) {
  const shown = useAtomValue(questionInboxAtom, (view) => listShowsLabels(view, rows));
  return shown ? (
    <View className={className}>
      <NeedsYouLabels />
    </View>
  ) : null;
}

function useOpenThread(environmentId: EnvironmentId) {
  const navigation = useNavigation();
  return (threadId: ThreadId) =>
    navigation.dispatch(StackActions.push("Thread", { environmentId, threadId }));
}

function TextLink(props: {
  readonly title: string;
  readonly className?: string;
  readonly onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="link"
      className="active:opacity-60"
      hitSlop={6}
      onPress={props.onPress}
    >
      <Text className={props.className ?? "text-xs text-primary-text"}>{props.title}</Text>
    </Pressable>
  );
}

function Facts(props: { readonly children: ReadonlyArray<ReactNode> }) {
  return (
    <View className="flex-row flex-wrap items-center gap-x-1.5">
      {props.children.filter(Boolean).map((fact, index) => (
        // The list is rebuilt whole from fixed positions.
        // oxlint-disable-next-line react/no-array-index-key
        <Fragment key={index}>
          {index > 0 ? <Text className={FACT}>·</Text> : null}
          {typeof fact === "string" ? <Text className={FACT}>{fact}</Text> : fact}
        </Fragment>
      ))}
    </View>
  );
}

const FACT = "shrink text-xs text-foreground-muted";

export interface RowPlace {
  readonly environmentId: EnvironmentId;
  /** Null while there is only one environment to tell apart. */
  readonly environmentLabel: string | null;
  readonly connected: boolean;
}

export interface RowNotice {
  readonly message: string;
  readonly description?: string;
  readonly onUndo?: () => void;
}

export function QuestionRow(
  props: RowPlace & { readonly item: QuestionInboxItem; readonly now: number },
) {
  const { item, environmentId } = props;
  const gt = useGT();
  const m = useMessages();
  const locale = useLocale();
  const openThread = useOpenThread(environmentId);
  // The list can arrive before the host says what this client may do. The buttons stay until it
  // refuses, and a press made before then waits for its word.
  const readOnly = useEnvironmentScopeDenied(environmentId, AuthOrchestrationOperateScope);
  const answer = useAtomCommand(questionInboxEnvironment.answer, {
    label: "question answer",
    reportFailure: false,
  });
  const notNeeded = useAtomCommand(questionInboxEnvironment.notNeeded, {
    label: "question not needed",
    reportFailure: false,
  });
  const undo = useAtomCommand(questionInboxEnvironment.undo, {
    label: "question undo",
    reportFailure: false,
  });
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
    setRequest(
      result._tag === "Success"
        ? { kind: "sent", undoing, before: item }
        : { kind: "refused", undoing, before: item, error: squashAtomCommandFailure(result) },
    );
  };
  const { pending, earlier, threads } = item;
  const secondsLeft = useVisibleSecondClock(pending !== null, (nowMs) =>
    pending === null ? 0 : undoSecondsLeft(pending.until, toServerClock(environmentId, nowMs)),
  );
  const held = pending === null ? null : heldAnswer(pending.label, secondsLeft, m);
  const recording = isRecording(request, item);
  const disabled =
    recording || request.kind === "sending" || request.kind === "sent" || !props.connected;
  const refusal = rowRefusal(request, item, m);
  const refusalThread = refusal?.threadId ?? null;
  const target = { environmentId, input: { id: item.id } };
  const asked = item.threadCount > 0 ? askedLine(item.threadCount, m) : null;
  return (
    <View className="gap-2 border-b border-border-subtle px-5 py-4">
      <Text className="text-base text-foreground">{item.question}</Text>
      <Facts>
        {[
          item.initiative,
          asked !== null && threads.length > 0 ? (
            <Menu
              actions={threads.map(({ threadId, title }) => ({ id: threadId, title }))}
              onPressAction={({ nativeEvent }) => {
                const thread = threads.find(({ threadId }) => threadId === nativeEvent.event);
                if (thread) openThread(thread.threadId);
              }}
            >
              <Pressable accessibilityRole="button" hitSlop={6}>
                <Text className={cn(FACT, "underline")}>{asked}</Text>
              </Pressable>
            </Menu>
          ) : (
            asked
          ),
          timeLeftLine(item.endsAt, props.now, m),
          item.estimateUsd === null ? null : `$${item.estimateUsd}`,
          props.environmentLabel,
        ]}
      </Facts>
      {earlier === null ? null : (
        <View className="flex-row flex-wrap gap-x-1">
          <Text className="text-xs text-foreground-muted">
            {earlierLead(earlier.at, locale, m)}
          </Text>
          <TextLink
            title={`“${earlier.quote}”`}
            onPress={() => {
              requestThreadMessageJump(
                scopedThreadKey(environmentId, earlier.threadId),
                earlier.messageId,
              );
              openThread(earlier.threadId);
            }}
          />
        </View>
      )}
      {held !== null ? (
        <View className="flex-row flex-wrap items-center gap-3">
          <Text className="min-w-0 shrink text-sm text-foreground">{held.line}</Text>
          {held.undo !== null && !readOnly ? (
            <Button
              size="compact"
              label={held.undo}
              disabled={disabled}
              onPress={() => void send(() => undo(target), true)}
            />
          ) : null}
        </View>
      ) : !readOnly ? (
        <>
          <View className="flex-row flex-wrap gap-2">
            {item.options.map((option) => (
              <View key={option.key} className="max-w-full grow">
                <Button
                  fullWidth
                  size="compact"
                  label={option.label}
                  disabled={disabled}
                  onPress={() =>
                    void send(() =>
                      answer({ environmentId, input: { id: item.id, optionKey: option.key } }),
                    )
                  }
                />
              </View>
            ))}
          </View>
          <Button
            tone="text"
            size="compact"
            label={gt`Not needed`}
            disabled={disabled}
            onPress={() => void send(() => notNeeded(target))}
          />
        </>
      ) : null}
      {recording ? (
        <Text accessibilityLiveRegion="polite" className="text-xs text-foreground-muted">
          {gt`Recording`}
        </Text>
      ) : null}
      {refusal === null ? null : refusalThread === null ? (
        <Text accessibilityRole="alert" className="text-xs text-danger-foreground">
          {refusal.text}
        </Text>
      ) : (
        <TextLink
          className="text-xs text-danger-foreground underline"
          title={refusal.text}
          onPress={() => openThread(refusalThread)}
        />
      )}
    </View>
  );
}

export function ReadyRow(
  props: RowPlace & {
    readonly item: ReadyToTryItem;
    readonly onNotice: (notice: RowNotice) => void;
    readonly older?: boolean;
  },
) {
  const { item, environmentId, onNotice } = props;
  const { threadId } = item;
  const gt = useGT();
  const m = useMessages();
  const openThread = useOpenThread(environmentId);
  const thread = useThreadShell({ environmentId, threadId });
  const permitted = useAtomValue(questionInboxEnvironment.readyDone.permissionAtom(environmentId));
  const readyDone = useAtomCommand(questionInboxEnvironment.readyDone, {
    label: "ready to try done",
    reportFailure: false,
  });
  const readyUndoDone = useAtomCommand(questionInboxEnvironment.readyUndoDone, {
    label: "ready to try undo",
    reportFailure: false,
  });
  const unsettle = useAtomCommand(threadEnvironment.unsettle, {
    label: "ready to try unsettle",
    reportFailure: false,
  });
  const [sending, setSending] = useState(false);
  const report = (result: AtomCommandResult<unknown, unknown>, message: string) => {
    if (result._tag === "Success") return true;
    onNotice({ message, description: failureDetail(squashAtomCommandFailure(result), m) });
    return false;
  };
  const done = async () => {
    setSending(true);
    const input = { environmentId, input: { threadId } };
    const marked = report(await readyDone(input), gt`Couldn't mark it done`);
    setSending(false);
    if (!marked) return;
    onNotice({
      message: gt`Marked done`,
      onUndo: () =>
        void readyUndoDone(input).then((result) => report(result, gt`Couldn't undo Done`)),
    });
  };
  const undoSettled = async () => {
    ThreadUndo.invalidate("settle", scopedThreadKey(environmentId, threadId));
    // Reason "user" keeps the thread active until real activity, so it does not settle again.
    const result = await unsettle({ environmentId, input: { threadId, reason: "user" } });
    report(result, gt`Couldn't unsettle the thread`);
  };
  const link = webLink(item.link);
  const night = nightWord(item);
  return (
    <View className="gap-1.5 border-b border-border-subtle px-5 py-4">
      <Text className="font-t3-medium text-base text-foreground">
        {item.what ?? item.threadTitle}
      </Text>
      {night === null ? null : (
        <Text
          className={cn(
            "text-xs",
            item.failed ? "text-danger-foreground" : "text-foreground-muted",
          )}
        >
          {m(night)}
        </Text>
      )}
      {item.how ? <Text className="text-sm text-foreground">{item.how}</Text> : null}
      {link === null ? null : (
        <TextLink
          title={link}
          onPress={() =>
            void tryOpenExternalUrl(link).then((opened) => {
              if (!opened) onNotice({ message: gt`Could not open the link` });
            })
          }
        />
      )}
      {item.installedOn.map((copy) => (
        <Text key={`${copy.place}:${copy.item}`} className="text-xs text-foreground-muted">
          {installedLine(copy, m)}
        </Text>
      ))}
      {unreadLines(item, m).map((line) => (
        <Text key={line} className="text-xs text-foreground-muted">
          {line}
        </Text>
      ))}
      {props.environmentLabel === null ? null : (
        <Text className="text-xs text-foreground-muted">{props.environmentLabel}</Text>
      )}
      {showsSettled(item, thread) ? (
        <View className="flex-row items-center gap-2">
          <Text className="text-xs text-foreground-muted">{gt({
            context: "thread state",
          })`Settled`}</Text>
          {permitted ? (
            <Button
              tone="text"
              size="compact"
              label={gt`Undo`}
              disabled={!props.connected}
              onPress={() => void undoSettled()}
            />
          ) : null}
        </View>
      ) : null}
      <View className="flex-row flex-wrap gap-2">
        <Button size="compact" label={gt`Open thread`} onPress={() => openThread(threadId)} />
        {permitted && !props.older ? (
          <Button
            tone="text"
            size="compact"
            label={gt`Done`}
            disabled={sending || !props.connected}
            onPress={() => void done()}
          />
        ) : null}
      </View>
    </View>
  );
}
