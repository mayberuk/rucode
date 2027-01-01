import { useAtomValue } from "@effect/atom-react";
import {
  scopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import { profileForEnvironment } from "@t3tools/client-runtime/state/sidebar-profiles/membership";
import { ThreadId, type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ChiefBehindProject, ChiefCard } from "@t3tools/contracts/chief";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { part, plural, useGT } from "gt-react";
import {
  ArrowUpRightIcon,
  CalendarClockIcon,
  CheckIcon,
  ClockAlertIcon,
  CloudOffIcon,
  LoaderIcon,
  type LucideIcon,
  Maximize2Icon,
  MessageCircleQuestionMarkIcon,
  MessageSquareIcon,
  Minimize2Icon,
  FolderGit2Icon,
} from "lucide-react";
import { useEffect, useState } from "react";

import { useNewThreadHandler } from "../../../hooks/useHandleNewThread";
import { useClientSettings } from "../../../hooks/useSettings";
import { useFormattingLocale } from "../../../i18n/I18nProvider";
import { useThreadShell } from "../../../state/entities";
import { useEnvironments } from "../../../state/environments";
import { environmentSummaries } from "../../../state/presentation";
import { chiefBehindProjectsAtomFamily } from "../../../rpc/chief";
import { ThreadDetailsControl } from "../../chat/ThreadDetailsControl";
import {
  THREAD_DETAILS_PANEL_LOCKED_ROW_CLASS as ROW,
  THREAD_DETAILS_PANEL_TEXT_CLASS as TEXT,
} from "../../chat/threadDetailsPanelStyles";
import { PROFILE_ICONS } from "../../sidebar/profiles/profileLook";
import { sidebarProfilesAtom } from "../../sidebar/profiles/useSidebarProfiles";
import { Button } from "../../ui/button";
import { ReadyItem, useDoneRows } from "../ChiefPanel";
import { timeOrDay } from "../usageLimits.logic";
import { useChiefLostSince } from "../useChief";
import {
  askedWhen,
  birdsEyeSections,
  type BirdsEyeWork,
  LINES_SHOWN,
  linkedChat,
  quietFor,
} from "./birdsEye.logic";
import { BirdsEyeSection } from "./BirdsEyeSection";
import { useBirdsEyeStore } from "./birdsEyeStore";
import { BirdsEyeUsage } from "./BirdsEyeUsage";
import { readyRow, useChiefStatus } from "./useChiefStatus";

type SectionId = "waiting" | "notMoving" | "running" | "comingUp" | "done" | "usage";

/** A phone takes the large place with the small size's folding sections. */
export type BirdsEyeLayout = "small" | "large" | "phone";

function useWorkspaceIcon() {
  const profiles = useAtomValue(sidebarProfilesAtom);
  return (
    environmentId: EnvironmentId,
    unprofiled: LucideIcon = MessageCircleQuestionMarkIcon,
  ): LucideIcon =>
    profiles.length === 0
      ? unprofiled
      : PROFILE_ICONS[profileForEnvironment(environmentId, profiles).icon];
}

/** A row's name: two lines where narrow, one that takes all the free room where wide. */
const ROW_NAME =
  "line-clamp-2 min-w-0 whitespace-normal wrap-anywhere font-normal text-foreground/90 @xl/birds-eye:line-clamp-1 @xl/birds-eye:flex-1";

function QuestionLine({
  card,
  icon: Icon,
  when,
  onOpenChat,
  onAnswer,
}: {
  card: ChiefCard;
  icon: LucideIcon;
  when: string;
  onOpenChat: (key: string) => void;
  onAnswer: (cardId: string) => void;
}) {
  const gt = useGT();
  const chat = linkedChat(card);
  const ref = chat ? scopeThreadRef(chat.environmentId, ThreadId.make(chat.id)) : null;
  const title = useThreadShell(ref)?.title;
  return (
    <ThreadDetailsControl
      variant="ghost"
      multiline
      onClick={() => (ref ? onOpenChat(scopedThreadKey(ref)) : onAnswer(card.id))}
      className="items-start pointer-coarse:min-h-11"
    >
      <Icon aria-hidden className="mt-0.5 size-4 shrink-0 text-icon-muted" />
      <span className="min-w-0 flex-1 whitespace-normal">
        <span dir="auto" className="line-clamp-4 font-normal wrap-anywhere text-foreground">
          {card.text}
        </span>
        <span className="flex min-w-0 items-center gap-1 text-xs font-normal text-muted-foreground">
          <span dir="auto" className="truncate">
            {title ?? card.from}
          </span>
          {ref ? <ArrowUpRightIcon aria-hidden className="size-3 shrink-0" /> : null}
          <span className="ms-auto shrink-0 ps-2 tabular-nums">{gt`asked ${{ time: when }}`}</span>
        </span>
        {card.checking ? (
          <span className="block text-xs font-normal text-muted-foreground">
            {gt`Checking if it's still needed`}
          </span>
        ) : null}
      </span>
    </ThreadDetailsControl>
  );
}

function BehindLine({
  project,
  when,
  onOpen,
}: {
  project: ChiefBehindProject;
  when: string;
  onOpen: () => void;
}) {
  const gt = useGT();
  const count = project.files ?? 0;
  const reason = {
    "changed-files": gt`${plural(
      { count: count },
      {
        one: part`${{ count: count }} changed file in the way`,
        other: part`${{ count: count }} changed files in the way`,
      },
    )}`,
    "local-commits": gt`local commits in the way`,
    "other-branch": gt`on another branch`,
    "no-upstream": gt`no upstream branch`,
    // The time already says it.
    "not-pulled": "",
  }[project.reason];
  return (
    <ThreadDetailsControl
      variant="ghost"
      multiline
      onClick={onOpen}
      className="items-start pointer-coarse:min-h-11"
    >
      <FolderGit2Icon aria-hidden className="mt-0.5 size-4 shrink-0 text-icon-muted" />
      <span className="flex min-w-0 flex-1 flex-col @xl/birds-eye:flex-row @xl/birds-eye:items-center @xl/birds-eye:gap-3">
        <span dir="auto" className={ROW_NAME}>
          {project.name}
        </span>
        <span className="flex min-w-0 gap-2 text-xs font-normal text-muted-foreground tabular-nums">
          {reason ? <span className="truncate">{reason}</span> : null}
          <span className="shrink-0">{when}</span>
        </span>
      </span>
    </ThreadDetailsControl>
  );
}

function WorkLine({
  item,
  icon: Icon,
  when,
  onOpen,
}: {
  item: BirdsEyeWork;
  icon: LucideIcon;
  when: string;
  onOpen: () => void;
}) {
  const detail = "shrink-0 empty:hidden";
  return (
    <ThreadDetailsControl
      variant="ghost"
      multiline
      onClick={onOpen}
      className="items-start pointer-coarse:min-h-11"
    >
      <Icon aria-hidden className="mt-0.5 size-4 shrink-0 text-icon-muted" />
      <span className="flex min-w-0 flex-1 flex-col @xl/birds-eye:flex-row @xl/birds-eye:items-center @xl/birds-eye:gap-3">
        <span dir="auto" className={ROW_NAME}>
          {item.title}
        </span>
        <span className="flex min-w-0 gap-2 text-xs font-normal text-muted-foreground tabular-nums @xl/birds-eye:contents">
          {item.chatTitle ? (
            <span dir="auto" className="min-w-0 truncate @xl/birds-eye:max-w-48">
              {item.chatTitle}
            </span>
          ) : null}
          <span className={detail}>{item.stage}</span>
          <span className={detail}>{item.pullRequest}</span>
          <span className={detail}>{when}</span>
        </span>
      </span>
    </ThreadDetailsControl>
  );
}

/** Everything Chief is tracking, from live sources only. */
export function BirdsEyeView({
  environmentId,
  threadId,
  layout,
  onLeave,
  onAnswerHere,
  onResize,
}: {
  environmentId: EnvironmentId;
  threadId: ThreadId;
  layout: BirdsEyeLayout;
  onLeave: () => void;
  /** Makes room for a question on the message box, which the large size hides. */
  onAnswerHere?: () => void;
  /** Changes to the other size; a phone has only one. */
  onResize?: () => void;
}) {
  const gt = useGT();
  const locale = useFormattingLocale();
  const format = useClientSettings((client) => client.timestampFormat);
  const status = useChiefStatus(environmentId, threadId, onLeave);
  const now = Date.parse(status.now);
  const chiefLostSince = useChiefLostSince();
  const connected = useAtomValue(environmentSummaries.connectedEnvironmentIdsAtom);
  const iconFor = useWorkspaceIcon();
  const newThread = useNewThreadHandler();
  const shown = useBirdsEyeStore((state) => state.shown);
  const behind =
    Option.getOrNull(
      AsyncResult.value(useAtomValue(chiefBehindProjectsAtomFamily({ environmentId, input: {} }))),
    ) ?? [];
  const { environments } = useEnvironments();
  const lostAt = new Map(
    status.homes.flatMap(({ environmentId: home, feed }) =>
      feed.kind === "lost" ? [[home, (feed.lostSince ?? feed.receivedAt).getTime()] as const] : [],
    ),
  );
  const apart = environments.filter(
    ({ environmentId: id, entry, connection }) =>
      id !== environmentId && entry.enabled && connection.phase !== "connected",
  );
  const starting = ({ environmentId: id, connection }: (typeof apart)[number]) =>
    !lostAt.has(id) && (connection.phase === "available" || connection.phase === "connecting");
  const lost = new Map<EnvironmentId, number | null>([
    ...apart
      .filter((login) => !starting(login))
      .map(({ environmentId: id }) => [id, null] as const),
    ...lostAt,
  ]);
  const view = birdsEyeSections({
    chief: {
      environmentId,
      lostSince: status.connected
        ? null
        : (chiefLostSince ?? (status.result._tag === "Success" ? status.result.timestamp : now)),
    },
    lost,
    connecting: new Set(apart.filter(starting).map(({ environmentId: id }) => id)),
    connected: new Set(connected),
    snapshot: status.snapshot,
    work: status.listed,
    behind,
    workLoading: status.homes.some(({ feed }) => feed.kind === "loading"),
    ready: [...status.first, ...status.more],
    readyLoading: false,
    shown,
    now: status.now,
  });

  const shownKey = view.waiting.lines.map(({ id }) => id).join("\n");
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- remembers what was on screen, so a line keeps its place in either size
  useEffect(() => {
    useBirdsEyeStore.setState({ shown: shownKey === "" ? [] : shownKey.split("\n") });
  }, [shownKey]);

  const large = layout === "large";
  const answerHere = (cardId: string) => {
    onAnswerHere?.();
    status.answerQuestion(cardId);
  };
  const ready = view.done.ready.map(readyRow);
  const doneCount = ready.length + view.done.finished.length + view.done.done.length;
  const newestDone = [
    ...view.done.finished.map((item) => ({ at: item.at, chat: item })),
    ...view.done.done.map((item) => ({ at: item.at, act: item })),
  ].toSorted((a, b) => Date.parse(b.at) - Date.parse(a.at));
  const doneRow = useDoneRows({
    done: status.snapshot?.done ?? null,
    stale: !status.connected,
    onUndo: status.undo,
  });
  const [openReady, setOpenReady] = useState<string | null>(null);
  const [unfolded, setUnfolded] = useState<ReadonlySet<string>>(new Set());
  const toggle = (id: string) =>
    setUnfolded((previous) => {
      const next = new Set(previous);
      if (!next.delete(id)) next.add(id);
      return next;
    });

  // Small and phone keep one section open: at first, the first one that has lines.
  const [chosen, setChosen] = useState<SectionId | null | undefined>(undefined);
  const sections = [
    ["waiting", view.waiting.lines.length, view.waiting.loading],
    [
      "notMoving",
      view.notMoving.lines.length + view.notMoving.projects.length,
      view.notMoving.loading,
    ],
    ["running", view.running.lines.length, view.running.loading],
    ["comingUp", view.comingUp.lines.length, view.comingUp.loading],
    ["done", doneCount, view.done.loading],
  ] as const;
  const firstWithLines = sections.find(([, count]) => count > 0)?.[0];
  if (
    chosen === undefined &&
    firstWithLines !== undefined &&
    sections.every(([, , loading]) => !loading)
  ) {
    setChosen(firstWithLines);
  }
  const current = chosen === undefined ? firstWithLines : chosen;
  const accordion = (id: SectionId) =>
    large ? {} : { open: current === id, onToggle: () => setChosen(current === id ? null : id) };
  const folded = (id: "comingUp" | "done") =>
    large ? { open: unfolded.has(id), onToggle: () => toggle(id), lead: true } : accordion(id);

  const clock = (at: string) => timeOrDay(Date.parse(at), now, format, locale);
  const resize = onResize ? (
    <Button
      size="icon-sm"
      variant="ghost-muted"
      aria-label={large ? gt`Shrink Bird's-eye view` : gt`Expand Bird's-eye view`}
      onClick={onResize}
    >
      {large ? <Minimize2Icon aria-hidden /> : <Maximize2Icon aria-hidden />}
    </Button>
  ) : null;

  const offline = view.offline.map(({ environmentId: id, since }) => (
    <OfflineLine
      key={id}
      environmentId={id}
      since={since === null ? null : clock(new Date(since).toISOString())}
    />
  ));
  if (view.chiefLost) {
    return (
      <div className="flex flex-col p-2">
        <div className="flex items-center gap-1">
          <div className="min-w-0 flex-1">{offline}</div>
          {resize}
        </div>
      </div>
    );
  }

  const work = (items: ReadonlyArray<BirdsEyeWork>, when: (item: BirdsEyeWork) => string) =>
    items.map((item) => (
      <WorkLine
        key={item.key}
        item={item}
        icon={iconFor(item.environmentId, MessageSquareIcon)}
        when={when(item)}
        onOpen={() => status.openWork(item.key)}
      />
    ));
  const capped = (
    id: string,
    moreTitle: string,
    items: ReadonlyArray<BirdsEyeWork>,
    when: (item: BirdsEyeWork) => string,
  ) => (
    <>
      {work(items.slice(0, LINES_SHOWN), when)}
      {items.length > LINES_SHOWN ? (
        <BirdsEyeSection
          title={moreTitle}
          count={items.length - LINES_SHOWN}
          open={unfolded.has(id)}
          onToggle={() => toggle(id)}
          lead
        >
          {work(items.slice(LINES_SHOWN), when)}
        </BirdsEyeSection>
      ) : null}
    </>
  );
  const present = ({ lines, loading }: { lines: ReadonlyArray<unknown>; loading: boolean }) =>
    loading || lines.length > 0;

  const still = view.notMoving.lines;
  const quiet = (item: BirdsEyeWork) => gt`quiet ${{ time: quietFor(item.heardAt, now, locale) }}`;
  const { projects } = view.notMoving;
  const behindFor = (project: ChiefBehindProject) =>
    gt`not updated for ${{ time: quietFor(project.since, now, locale) }}`;
  const notMoving = present({
    lines: [...still, ...projects],
    loading: view.notMoving.loading,
  }) ? (
    <BirdsEyeSection
      icon={ClockAlertIcon}
      title={gt`Not moving`}
      count={still.length + projects.length}
      summary={still[0] ? quiet(still[0]) : projects[0] ? behindFor(projects[0]) : null}
      loading={view.notMoving.loading}
      empty={still.length + projects.length === 0}
      {...accordion("notMoving")}
    >
      {capped("moreStill", gt`More not moving`, still, quiet)}
      {projects.map((project) => (
        <BehindLine
          key={project.projectId}
          project={project}
          when={behindFor(project)}
          onOpen={() => {
            onLeave();
            void newThread(scopeProjectRef(environmentId, project.projectId), {
              environmentSelection: "manual",
            });
          }}
        />
      ))}
    </BirdsEyeSection>
  ) : null;

  const moving = view.running.lines;
  const next = moving.find(({ expectedAt }) => expectedAt !== null)?.expectedAt;
  const running = present(view.running) ? (
    <BirdsEyeSection
      icon={LoaderIcon}
      title={gt`Running`}
      count={moving.length}
      summary={next ? gt`due ${{ time: clock(next) }}` : null}
      loading={view.running.loading}
      empty={moving.length === 0}
      {...accordion("running")}
    >
      {capped("moreRunning", gt`More running`, moving, (item) =>
        item.expectedAt === null ? "" : gt`due ${{ time: clock(item.expectedAt) }}`,
      )}
    </BirdsEyeSection>
  ) : null;

  const upcoming = view.comingUp.lines;
  const coming = present(view.comingUp) ? (
    <BirdsEyeSection
      icon={CalendarClockIcon}
      title={gt`Coming up`}
      count={upcoming.length}
      summary={upcoming[0] ? clock(upcoming[0].at) : null}
      loading={view.comingUp.loading}
      empty={upcoming.length === 0}
      indent
      {...folded("comingUp")}
    >
      {upcoming.map((item) => {
        const time = (
          <span className="shrink-0 text-xs font-normal text-muted-foreground tabular-nums">
            {clock(item.at)}
          </span>
        );
        if (item.kind === "reminder") {
          return (
            <div key={item.id} className={`flex items-center ${ROW}`}>
              <span className="min-w-0 flex-1 truncate font-normal text-foreground/90">
                {item.title}
              </span>
              {time}
            </div>
          );
        }
        return (
          <ThreadDetailsControl
            key={item.id}
            variant="ghost"
            multiline
            aria-label={
              item.kind === "question" ? gt`Answer now: ${{ title: item.title }}` : undefined
            }
            onClick={() =>
              item.kind === "question" && item.cardId !== null
                ? answerHere(item.cardId)
                : status.openWork(item.id)
            }
            className="pointer-coarse:min-h-11"
          >
            <span dir="auto" className="min-w-0 flex-1 truncate font-normal text-foreground/90">
              {item.title}
            </span>
            {time}
          </ThreadDetailsControl>
        );
      })}
    </BirdsEyeSection>
  ) : null;

  const done =
    view.done.loading || doneCount > 0 ? (
      <BirdsEyeSection
        icon={CheckIcon}
        title={
          view.done.since === null ? gt`Done` : gt`Done since ${{ time: clock(view.done.since) }}`
        }
        count={doneCount}
        summary={
          ready.length > 0
            ? gt`${plural(
                { count: ready.length },
                {
                  one: part`${{ count: ready.length }} to try`,
                  other: part`${{ count: ready.length }} to try`,
                },
              )}`
            : null
        }
        loading={view.done.loading}
        empty={doneCount === 0}
        indent
        {...folded("done")}
      >
        {ready.map((item) => (
          <ReadyItem
            key={`${item.key}:${item.reportedAt}`}
            item={item}
            open={openReady === item.key}
            onToggle={() => setOpenReady(openReady === item.key ? null : item.key)}
            onOpenReady={status.openReadyItem}
            onAnswerReady={status.answerWork}
            onSayWhatIsWrong={status.sayWhatIsWrong}
          />
        ))}
        {newestDone.length > 0 ? (
          <ul className={`flex list-none flex-col ${TEXT}`}>
            {newestDone.map((line) =>
              "act" in line ? (
                doneRow(line.act, clock(line.at))
              ) : (
                <li key={line.chat.id} className="flex flex-col">
                  <ThreadDetailsControl
                    variant="ghost"
                    multiline
                    onClick={() =>
                      status.openThread(
                        scopedThreadKey(
                          scopeThreadRef(line.chat.environmentId, line.chat.threadId),
                        ),
                      )
                    }
                    className="pointer-coarse:min-h-11"
                  >
                    <span
                      dir="auto"
                      className="min-w-0 flex-1 truncate font-normal text-foreground/90"
                    >
                      {line.chat.title}
                    </span>
                    <span className="shrink-0 text-xs font-normal text-muted-foreground tabular-nums">
                      {clock(line.at)}
                    </span>
                  </ThreadDetailsControl>
                </li>
              ),
            )}
          </ul>
        ) : null}
      </BirdsEyeSection>
    ) : null;

  const waiting = view.waiting.lines;
  return (
    <div className="@container/birds-eye flex flex-col gap-0.5 p-2">
      {offline}
      <BirdsEyeSection
        icon={MessageCircleQuestionMarkIcon}
        iconClassName={waiting.length > 0 ? "text-info-foreground" : "text-icon-muted"}
        title={gt`Waits for you`}
        count={view.waiting.more ? `${waiting.length}+` : waiting.length}
        loading={view.waiting.loading}
        empty={waiting.length === 0}
        action={resize}
        {...accordion("waiting")}
      >
        {waiting.map((card) => {
          const chat = linkedChat(card);
          return (
            <QuestionLine
              key={card.id}
              card={card}
              icon={iconFor(
                chat?.environmentId ?? ((card.workspaceId ?? environmentId) as EnvironmentId),
              )}
              when={askedWhen(card.askedAt, now, format, locale, gt`yesterday`)}
              onOpenChat={status.openThread}
              onAnswer={answerHere}
            />
          );
        })}
        {view.waiting.more ? (
          <p className="px-2.5 py-1 ps-9.25 text-xs text-muted-foreground">{gt`More after these`}</p>
        ) : null}
      </BirdsEyeSection>
      {notMoving}
      {running}
      {coming}
      {done}
      <BirdsEyeUsage
        environmentId={environmentId}
        threadId={threadId}
        lost={lost}
        {...(layout === "phone"
          ? {
              fold: {
                open: current === "usage",
                onToggle: () => setChosen(current === "usage" ? null : "usage"),
              },
            }
          : {})}
      />
    </div>
  );
}

function OfflineLine({
  environmentId,
  since,
}: {
  environmentId: EnvironmentId;
  since: string | null;
}) {
  const gt = useGT();
  const profiles = useAtomValue(sidebarProfilesAtom);
  const environment = useEnvironments().environments.find(
    (entry) => entry.environmentId === environmentId,
  );
  const name =
    (profiles.length > 1
      ? profileForEnvironment(environmentId, profiles).name
      : environment?.label) ?? environmentId;
  return (
    <p className="flex items-center gap-2 px-2.5 py-1 text-xs text-muted-foreground">
      <CloudOffIcon aria-hidden className="size-3.5 shrink-0 text-icon-muted" />
      <span className="min-w-0 wrap-anywhere">
        {since === null
          ? gt`${{ server: name }} offline`
          : gt`${{ name }} offline since ${{ time: since }}`}
      </span>
    </p>
  );
}
