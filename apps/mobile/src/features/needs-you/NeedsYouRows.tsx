import { useAtomValue } from "@effect/atom-react";
import { toServerClock } from "@t3tools/client-runtime/clock";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { undoSecondsLeft } from "@t3tools/client-runtime/state/question-inbox-view";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import {
  type EnvironmentId,
  type QuestionInboxItem,
  type ReadyToTryItem,
  type ThreadId,
} from "@t3tools/contracts";
import { StackActions, useNavigation } from "@react-navigation/native";
import { useGT, useLocale, useMessages } from "gt-react-native";
import { useRef, useState } from "react";
import { Pressable, View } from "react-native";

import { RelativeTime } from "../../components/RelativeTime";
import { SymbolView, type AppSymbolName } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { cn } from "../../lib/cn";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { questionInboxAtom, questionInboxEnvironment } from "../../state/questionInbox";
import { useAtomCommand } from "../../state/use-atom-command";
import { useVisibleSecondClock } from "../threads/use-visible-second-clock";
import {
  installedWord,
  listShowsLabels,
  nightWord,
  questionControls,
  refusalLine,
  webLink,
} from "./needsYou.logic";

function Label(props: {
  readonly icon: AppSymbolName;
  readonly word: string;
  readonly count: number;
  readonly textClassName: string;
  readonly iconClassName: string;
}) {
  const navigation = useNavigation();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`${props.word}, ${props.count}`}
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
        {`${props.word} ${props.count}`}
      </Text>
    </Pressable>
  );
}

/** The two counts that open the screen; a count of zero has no label. */
export function NeedsYouLabels() {
  const gt = useGT();
  const needsYou = useAtomValue(questionInboxAtom, (view) => view.inbox.needsYou);
  const ready = useAtomValue(questionInboxAtom, (view) => view.inbox.readyCount);
  if (needsYou === 0 && ready === 0) return null;
  return (
    <View className="flex-row flex-wrap items-center gap-4">
      {needsYou > 0 ? (
        <Label
          icon="questionmark.circle.fill"
          word={gt`Needs you`}
          count={needsYou}
          textClassName="text-warning-foreground"
          iconClassName="accent-warning-foreground"
        />
      ) : null}
      {ready > 0 ? (
        <Label
          icon="checkmark.circle"
          word={gt`Ready to try`}
          count={ready}
          textClassName="text-foreground-muted"
          iconClassName="accent-foreground-muted"
        />
      ) : null}
    </View>
  );
}

/** The labels for the top of the thread list while no thread is Chief, otherwise null. */
export function useNeedsYouListLine(className: string) {
  const shown = useAtomValue(questionInboxAtom, listShowsLabels);
  return shown ? (
    <View className={className}>
      <NeedsYouLabels />
    </View>
  ) : null;
}

/** One command at a time for a row, holding the reason the last one failed. */
function useRowAction() {
  const gt = useGT();
  const m = useMessages();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Taken in the handler: a second tap can land before the busy state renders.
  const acting = useRef(false);
  const run = async <A, E>(
    work: () => Promise<AtomCommandResult<A, E>>,
    onSuccess?: () => void,
  ) => {
    if (acting.current) return;
    acting.current = true;
    setBusy(true);
    setError(null);
    const result = await work();
    acting.current = false;
    setBusy(false);
    if (result._tag === "Success") onSuccess?.();
    else if (!isAtomCommandInterrupted(result)) {
      const failure = squashAtomCommandFailure(result);
      setError(
        refusalLine(failure, m) ??
          errorDisplayMessage(failure, m) ??
          gt`That didn't work. Try again.`,
      );
    }
  };
  return { busy, error, run };
}

function useOpenThread(environmentId: EnvironmentId) {
  const navigation = useNavigation();
  return (threadId: ThreadId) =>
    navigation.dispatch(StackActions.push("Thread", { environmentId, threadId }));
}

function ThreadLink(props: { readonly title: string; readonly onPress: () => void }) {
  return (
    <Pressable accessibilityRole="link" hitSlop={6} onPress={props.onPress}>
      <Text className="text-sm text-primary-text">{props.title}</Text>
    </Pressable>
  );
}

function ErrorLine(props: { readonly text: string | null }) {
  return props.text === null ? null : (
    <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
      {props.text}
    </Text>
  );
}

export interface RowPlace {
  readonly environmentId: EnvironmentId;
  /** Null while there is only one environment to tell apart. */
  readonly environmentLabel: string | null;
  readonly connected: boolean;
}

export function QuestionRow(props: RowPlace & { readonly item: QuestionInboxItem }) {
  const { item, environmentId } = props;
  const gt = useGT();
  const locale = useLocale();
  const openThread = useOpenThread(environmentId);
  const permitted = useAtomValue(questionInboxEnvironment.answer.permissionAtom(environmentId));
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
  const { busy, error, run } = useRowAction();
  const { pending, progress, earlier } = item;
  const secondsLeft = useVisibleSecondClock(pending !== null, (nowMs) =>
    pending === null ? 0 : undoSecondsLeft(pending.until, toServerClock(environmentId, nowMs)),
  );
  const controls = questionControls(item, secondsLeft);
  const disabled = busy || !permitted || !props.connected;
  const target = { environmentId, input: { id: item.id } };
  const meta = [
    item.initiative,
    props.environmentLabel,
    item.estimateUsd === null ? null : `$${item.estimateUsd.toFixed(2)}`,
  ].filter(Boolean);
  const pick = item.options.find((option) => option.key === item.wouldPick)?.label;
  const unlisted = item.threadCount - item.threads.length;
  return (
    <View className="gap-2 border-b border-border-subtle px-5 py-3">
      <Text className="text-xs text-foreground-muted">
        {meta.length > 0 ? `${meta.join(" · ")} · ` : null}
        <RelativeTime timestamp={item.raisedAt} />
      </Text>
      <Text className="font-t3-medium text-base text-foreground">{item.question}</Text>
      {item.changed === null ? null : (
        <Text className="text-sm text-foreground-muted">{item.changed}</Text>
      )}
      {item.wouldPick === null ? null : (
        <Text className="text-sm text-foreground-muted">
          {gt`Would pick ${{ option: pick ?? item.wouldPick }}`}
        </Text>
      )}
      {item.endsAt === null || item.parkedAt !== null ? null : (
        <Text className="text-sm text-foreground-muted">
          {gt`Ends ${{
            time: new Date(item.endsAt).toLocaleString(locale, {
              dateStyle: "short",
              timeStyle: "short",
            }),
          }}`}
        </Text>
      )}
      {earlier === null ? null : (
        <ThreadLink title={`“${earlier.quote}”`} onPress={() => openThread(earlier.threadId)} />
      )}
      {item.threads.map((thread) => (
        <ThreadLink
          key={thread.threadId}
          title={thread.title}
          onPress={() => openThread(thread.threadId)}
        />
      ))}
      {unlisted > 0 ? (
        <Text className="text-xs text-foreground-muted">{`+${unlisted}`}</Text>
      ) : null}
      {progress?.status === "failed" ? (
        <ErrorLine text={progress.detail ?? gt`The answer was not recorded.`} />
      ) : null}
      <ErrorLine text={error} />
      {pending !== null ? (
        <View className="flex-row items-center gap-3">
          <Text className="min-w-0 flex-1 text-sm text-foreground">
            {controls === "undo"
              ? `${pending.label} · ${gt`${{ seconds: secondsLeft }} s`}`
              : pending.label}
          </Text>
          {controls === "undo" ? (
            <Button
              size="compact"
              label={gt`Undo`}
              disabled={disabled}
              onPress={() => void run(() => undo(target))}
            />
          ) : null}
        </View>
      ) : controls === "recording" ? (
        <Text className="text-sm text-foreground-muted">
          {gt`Recording ${{ answer: progress?.label ?? "" }}`}
        </Text>
      ) : (
        <>
          <View className="flex-row flex-wrap gap-2">
            {item.options.map((option) => (
              <View key={option.key} className="grow">
                <Button
                  fullWidth
                  size="compact"
                  label={option.label}
                  disabled={disabled}
                  onPress={() =>
                    void run(() =>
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
            onPress={() => void run(() => notNeeded(target))}
          />
        </>
      )}
      {permitted ? null : <Text className="text-xs text-foreground-muted">{gt`Read-only`}</Text>}
    </View>
  );
}

export function ReadyRow(
  props: RowPlace & {
    readonly item: ReadyToTryItem;
    /** Called once Done or Undo has been recorded. */
    readonly onChanged?: () => void;
  },
) {
  const { item, environmentId } = props;
  const gt = useGT();
  const m = useMessages();
  const openThread = useOpenThread(environmentId);
  const permitted = useAtomValue(questionInboxEnvironment.readyDone.permissionAtom(environmentId));
  const done = useAtomCommand(questionInboxEnvironment.readyDone, {
    label: "ready to try done",
    reportFailure: false,
  });
  const undoDone = useAtomCommand(questionInboxEnvironment.readyUndoDone, {
    label: "ready to try undo",
    reportFailure: false,
  });
  const { busy, error, run } = useRowAction();
  const link = webLink(item.link);
  const night = nightWord(item);
  return (
    <View className="gap-1 border-b border-border-subtle px-5 py-3">
      <Text className="text-xs text-foreground-muted">
        {props.environmentLabel === null ? null : `${props.environmentLabel} · `}
        <RelativeTime timestamp={item.reportedAt} />
      </Text>
      <ThreadLink title={item.threadTitle} onPress={() => openThread(item.threadId)} />
      {night === null ? null : (
        <Text
          className={cn(
            "text-sm",
            item.failed ? "text-danger-foreground" : "text-foreground-muted",
          )}
        >
          {m(night)}
        </Text>
      )}
      {item.what === null ? null : <Text className="text-base text-foreground">{item.what}</Text>}
      {item.how === null ? null : <Text className="text-sm text-foreground-muted">{item.how}</Text>}
      {link === null ? null : (
        <Pressable accessibilityRole="link" onPress={() => void tryOpenExternalUrl(link)}>
          <Text className="text-sm text-primary-text" numberOfLines={1}>
            {link}
          </Text>
        </Pressable>
      )}
      {item.installedOn.map((copy) => (
        <Text key={`${copy.place}:${copy.item}`} className="text-sm text-foreground-muted">
          {[
            m(installedWord(copy)),
            [copy.item, copy.version].filter(Boolean).join(" "),
            copy.place,
          ].join(" · ")}
        </Text>
      ))}
      {item.unreadPullRequests?.map((pullRequest) => (
        <Text key={pullRequest} className="text-sm text-foreground-muted">
          {gt`Couldn't read the state of ${{ pullRequest }}`}
        </Text>
      ))}
      <ErrorLine text={error} />
      <Button
        size="compact"
        label={item.doneAt === null ? gt`Done` : gt`Undo`}
        disabled={busy || !permitted || !props.connected}
        onPress={() =>
          void run(
            () =>
              (item.doneAt === null ? done : undoDone)({
                environmentId,
                input: { threadId: item.threadId },
              }),
            props.onChanged,
          )
        }
      />
    </View>
  );
}
