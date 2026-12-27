import { useLocation } from "@tanstack/react-router";
import { olderAfterRead, soonestFirst } from "@t3tools/client-runtime/state/question-inbox-view";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { plural, part, useGT } from "gt-react";
import { ChevronRightIcon, CircleCheckIcon, CircleHelpIcon } from "lucide-react";
import { type ReactNode, useState } from "react";
import { flushSync } from "react-dom";

import { PageEmptyState } from "~/components/PageEmptyState";
import { ProjectFavicon } from "~/components/ProjectFavicon";
import { Button } from "~/components/ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "~/components/ui/collapsible";
import { SidebarInset } from "~/components/ui/sidebar";
import { Skeleton } from "~/components/ui/skeleton";
import { WorkspacePageHeader } from "~/components/WorkspacePageHeader";
import { isElectron } from "~/env";
import { useNowMinute } from "~/hooks/useNowMinute";
import { workspaceAreaProps } from "~/lib/workspaceFocus";
import { useProjects, useQuietThreadShells } from "~/state/entities";
import { questionInboxEnvironment } from "~/state/questionInbox";
import { useAtomCommand } from "~/state/use-atom-command";
import { textDirection } from "~/textDirection";

import { ChatRow, LaterWorkRow } from "./ChatRow";
import { QuestionRow } from "./QuestionRow";
import { ReadyRow } from "./ReadyRow";
import { type InboxQuestion, type InboxReadyItem, useQuestionInbox } from "./useQuestionInbox";
import { useWaitingChats, type WaitingChat } from "./useWaitingChats";

type Inbox = ReturnType<typeof useQuestionInbox>;

const questionKey = (question: InboxQuestion) => `${question.environmentId}:${question.id}`;

/** One thread can have several older entries. */
const readyKey = (item: InboxReadyItem) =>
  `${item.environmentId}:${item.threadId}:${item.reportedAt}`;

/** The key of the one open item, and what a row needs to open or close itself. */
interface Opener {
  readonly isOpen: (key: string) => boolean;
  readonly set: (key: string, open: boolean) => void;
  readonly answered: (key: string) => void;
}

function Fold(props: { label: string; children: ReactNode; onOpen?: () => void }) {
  return (
    <Collapsible onOpenChange={(open) => (open ? props.onOpen?.() : undefined)}>
      <CollapsibleTrigger className="group flex min-h-9 items-center gap-1 rounded-md font-medium text-muted-foreground text-xs outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring pointer-coarse:min-h-11">
        <ChevronRightIcon aria-hidden className="size-3.5 group-data-panel-open:rotate-90" />
        {props.label}
      </CollapsibleTrigger>
      <CollapsiblePanel className="-mx-3">
        <div className="px-3">{props.children}</div>
      </CollapsiblePanel>
    </Collapsible>
  );
}

function Older({
  inbox,
  opener,
  projectOf,
}: {
  inbox: Inbox;
  opener: Opener;
  projectOf: ProjectOf;
}) {
  const gt = useGT();
  const readyOlder = useAtomCommand(questionInboxEnvironment.readyOlder, {
    reportFailure: false,
  });
  const [older, setOlder] = useState<{
    status: "loading" | "loaded" | "failed";
    items: ReadonlyArray<InboxReadyItem>;
  }>({ status: "loading", items: [] });

  const load = async () => {
    setOlder(({ items }) => ({ status: "loading", items }));
    const reads = await Promise.all(
      inbox.readable.map(async (environmentId: EnvironmentId) => {
        const result = await readyOlder({ environmentId, input: {} });
        return { environmentId, items: result._tag === "Success" ? result.value.items : null };
      }),
    );
    setOlder(({ items }) => ({
      status: reads.some((read) => read.items === null) ? "failed" : "loaded",
      items: olderAfterRead(items, reads),
    }));
  };

  return (
    <Fold label={`${gt`Older`} ${inbox.view.olderTotal}`} onOpen={() => void load()}>
      <ul>
        {older.items.map((item) => {
          const key = readyKey(item);
          return (
            <li key={key}>
              <ReadyRow
                item={item}
                projectTitle={projectOf(item.environmentId, item.threadId)?.title ?? null}
                environmentName={inbox.multiple ? inbox.name(item.environmentId) : null}
                open={opener.isOpen(key)}
                onOpenChange={(open) => opener.set(key, open)}
                older
              />
            </li>
          );
        })}
      </ul>
      {older.status === "loading" ? (
        <div role="status" aria-label={gt`Loading older entries`} className="space-y-2 py-3">
          <Skeleton className="h-3.5 w-3/5" />
          <Skeleton className="h-3 w-32" />
        </div>
      ) : null}
      {older.status === "failed" ? (
        <p
          role="alert"
          className="flex items-center gap-2 py-3 text-destructive-foreground text-xs"
        >
          <span>{gt`Couldn't read the older entries`}</span>
          <Button size="xs" variant="outline" onClick={() => void load()}>
            {gt`Retry`}
          </Button>
        </p>
      ) : null}
    </Fold>
  );
}

function Problems({ inbox }: { inbox: Inbox }) {
  const gt = useGT();
  const now = Date.parse(`${useNowMinute()}Z`);
  const lastRead = (asOf: string) => {
    const count = Math.max(0, Math.floor((now - Date.parse(asOf)) / 60_000));
    return gt`${plural(
      { count },
      {
        one: part`Last read ${{ count }} minute ago`,
        other: part`Last read ${{ count }} minutes ago`,
      },
    )}`;
  };
  const lines = [
    ...inbox.offline.map(({ environmentId, label: name }) => ({
      environmentId,
      text: gt`${{ name }} is offline`,
      retry: false,
    })),
    ...inbox.outdated.map((environmentId) => ({
      environmentId,
      text: gt`Update RuCode on ${{ name: inbox.name(environmentId) }} to see its questions`,
      retry: false,
    })),
    ...inbox.problems.map(({ environmentId, status, asOf }) => {
      const name = inbox.name(environmentId);
      if (status === "dp-missing") {
        return { environmentId, text: gt`dispatch is not installed on ${{ name }}`, retry: false };
      }
      if (status === "dp-too-old") {
        return { environmentId, text: gt`dispatch on ${{ name }} is too old`, retry: false };
      }
      const failure = gt`Couldn't read the questions on ${{ name }}`;
      return {
        environmentId,
        text:
          asOf === null || now - Date.parse(asOf) < 60_000
            ? failure
            : `${failure} · ${lastRead(asOf)}`,
        retry: true,
      };
    }),
  ];
  return lines.map((line) => (
    <div
      key={`${line.environmentId}:${line.text}`}
      role="status"
      className="flex flex-wrap items-center gap-2 pt-3 text-sm text-warning-foreground last-of-type:pb-6"
    >
      <span className="min-w-0 wrap-anywhere">{line.text}</span>
      {line.retry ? (
        <Button size="xs" variant="outline" onClick={() => inbox.retry(line.environmentId)}>
          {gt`Retry`}
        </Button>
      ) : null}
    </div>
  ));
}

/** The project of a thread, when this client knows the thread. */
function useProjectOf() {
  const projects = new Map(
    useProjects().map((project) => [`${project.environmentId}:${project.id}`, project]),
  );
  const projectIds = new Map(
    useQuietThreadShells().map((thread) => [
      `${thread.environmentId}:${thread.id}`,
      `${thread.environmentId}:${thread.projectId}`,
    ]),
  );
  return (environmentId: EnvironmentId, threadId: ThreadId | undefined) =>
    projects.get(projectIds.get(`${environmentId}:${threadId}`) ?? "") ?? null;
}

type ProjectOf = ReturnType<typeof useProjectOf>;

const projectOfQuestion = (question: InboxQuestion, projectOf: ProjectOf) =>
  question.threads
    .map(({ threadId }) => projectOf(question.environmentId, threadId))
    .find((project) => project !== null) ?? null;

interface Group {
  readonly title: string | null;
  readonly project: ReturnType<ProjectOf>;
  readonly questions: Array<InboxQuestion>;
  readonly chats: Array<WaitingChat>;
}

function groupByProject(
  questions: ReadonlyArray<InboxQuestion>,
  chats: ReadonlyArray<WaitingChat>,
  projectOf: ProjectOf,
): ReadonlyArray<Group> {
  const groups = new Map<string, Group>();
  const groupOf = (project: ReturnType<ProjectOf>, fallback: string | null) => {
    const title = project?.title ?? fallback;
    const key = title ?? "";
    const group = groups.get(key) ?? { title, project, questions: [], chats: [] };
    groups.set(key, group);
    return group;
  };
  for (const question of questions) {
    groupOf(projectOfQuestion(question, projectOf), question.initiative).questions.push(question);
  }
  for (const chat of chats) {
    const { environmentId, id } = chat.thread;
    groupOf(projectOf(environmentId, id), null).chats.push(chat);
  }
  return [...groups.values()];
}

function Questions(props: {
  inbox: Inbox;
  opener: Opener;
  items: ReadonlyArray<InboxQuestion>;
  laterIn?: ProjectOf;
}) {
  const { inbox, opener } = props;
  return props.items.map((question) => {
    const key = questionKey(question);
    return (
      <li key={key} data-question={question.id} data-inbox-item={key}>
        <QuestionRow
          question={question}
          environmentName={inbox.multiple ? inbox.name(question.environmentId) : null}
          {...(props.laterIn
            ? {
                laterIn: projectOfQuestion(question, props.laterIn)?.title ?? question.initiative,
              }
            : {})}
          open={opener.isOpen(key)}
          onOpenChange={(open) => opener.set(key, open)}
          onAnswered={() => opener.answered(key)}
        />
      </li>
    );
  });
}

export function NeedsYouPage() {
  const gt = useGT();
  const inbox = useQuestionInbox();
  const { view } = inbox;
  const chats = useWaitingChats(view);
  const projectOf = useProjectOf();
  const now = Date.parse(`${useNowMinute()}:00Z`);
  const cameForReady = useLocation({ select: ({ hash }) => hash === "ready-to-try" });
  // Undefined until the user opens or closes something; null keeps everything closed.
  const [chosen, setChosen] = useState<string | null>();

  const ready = view.ready.filter((item) => item.doneAt === null);
  const waiting = view.needsYou + chats.length;
  const questions = soonestFirst(view.questions, now);
  const unanswered = questions.filter(
    ({ pending, progress }) => pending === null && progress?.status !== "recording",
  );
  const [firstQuestion] = unanswered;
  const [firstReady] = ready;
  const suggested =
    firstQuestion !== undefined && !(cameForReady && firstReady !== undefined)
      ? questionKey(firstQuestion)
      : firstReady !== undefined && (cameForReady || chats.length === 0)
        ? readyKey(firstReady)
        : null;
  const openKey = chosen === undefined ? suggested : chosen;
  const opener: Opener = {
    isOpen: (key) => key === openKey,
    set: (key, open) => setChosen(open ? key : null),
    answered: (key) => {
      const column = document.querySelector('[data-page="needs-you"]');
      const item = column?.querySelector(`[data-inbox-item="${CSS.escape(key)}"]`);
      const focused = document.activeElement;
      // The browser drops the focus of a pressed answer once its button is disabled.
      const hadFocus = focused === document.body || (item?.contains(focused) ?? false);
      const next = unanswered.find((question) => questionKey(question) !== key);
      flushSync(() =>
        setChosen((current) =>
          current !== undefined && current !== key ? current : next && questionKey(next),
        ),
      );
      if (hadFocus) column?.querySelector<HTMLElement>("[aria-expanded=true]")?.focus();
    },
  };

  const nothingWaiting =
    waiting === 0 &&
    view.questions.length === 0 &&
    inbox.read &&
    inbox.loading.length === 0 &&
    !inbox.failed;
  const showsReady = ready.length > 0 || view.olderTotal > 0;

  return (
    <SidebarInset
      {...workspaceAreaProps("needs-you", 1)}
      data-page="needs-you"
      className="h-dvh min-h-0 overflow-hidden overscroll-y-none"
    >
      <WorkspacePageHeader electron={isElectron} reserveNativeControls={isElectron}>
        <div className="mx-auto flex w-full max-w-184 items-center gap-2 sm:px-6">
          <h1 className="truncate font-medium text-sm">{gt`Needs you`}</h1>
          {waiting > 0 && !inbox.skeleton ? (
            <span className="text-muted-foreground text-sm tabular-nums">
              {inbox.incomplete ? `${waiting}+` : waiting}
            </span>
          ) : null}
        </div>
      </WorkspacePageHeader>
      <div className="topbar-scroll-fade scrollbar-gutter-both min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto w-full max-w-184 px-4 pt-2 pb-16 sm:px-6">
          <div>
            <Problems inbox={inbox} />
          </div>
          {inbox.noEnvironment ? (
            <PageEmptyState
              className="py-16"
              icon={<CircleHelpIcon />}
              title={gt`No environment connected`}
              description={gt`Connect an environment to see what needs you.`}
            />
          ) : null}
          {inbox.skeleton ? (
            <div role="status" aria-label={gt`Loading questions`} className="py-4">
              {[0, 1, 2].map((index) => (
                <div key={index} className="flex h-9 items-center">
                  <Skeleton className={index === 1 ? "h-3.5 w-2/5" : "h-3.5 w-3/5"} />
                </div>
              ))}
            </div>
          ) : null}
          {view.lastRefusal ? (
            <div className="pt-3 text-sm wrap-anywhere">
              <p>{gt`The “yes” you typed in chat was not used.`}</p>
              <p className="whitespace-pre-wrap text-muted-foreground">{view.lastRefusal.detail}</p>
            </div>
          ) : null}
          {groupByProject(questions, chats, projectOf).map((group) => (
            <section key={group.title ?? ""} className="pt-6 first-of-type:pt-2">
              <h2 className="flex h-8 items-center gap-2 text-muted-foreground text-xs">
                {group.project ? (
                  <span aria-hidden className="contents">
                    <ProjectFavicon project={group.project} className="size-4 shrink-0" />
                  </span>
                ) : null}
                <span className="truncate" dir={textDirection(group.title ?? "")}>
                  {group.title ?? gt`Other`}
                </span>
              </h2>
              <ul>
                <Questions inbox={inbox} opener={opener} items={group.questions} />
                {group.chats.map((chat) => (
                  <li key={`${chat.thread.environmentId}:${chat.thread.id}`}>
                    <ChatRow chat={chat} />
                  </li>
                ))}
              </ul>
            </section>
          ))}
          {!nothingWaiting ? null : showsReady ? (
            <p className="pt-8 text-sm">{gt`Nothing needs you right now`}</p>
          ) : (
            <PageEmptyState
              className="py-24"
              icon={<CircleCheckIcon />}
              title={gt`Nothing needs you right now`}
              description={gt`Questions from your agents show up here once you can answer them, and finished work shows up when you can try it.`}
            />
          )}
          {showsReady ? (
            <section id="ready-to-try" className="scroll-mt-4 pt-10">
              <h2 className="flex h-9 items-center gap-2 font-medium text-sm">
                {gt`Ready to try`}
                {ready.length > 0 ? (
                  <span className="font-normal text-muted-foreground tabular-nums">
                    {ready.length}
                  </span>
                ) : null}
              </h2>
              <ul>
                {ready.map((item) => {
                  const key = readyKey(item);
                  return (
                    <li key={key}>
                      <ReadyRow
                        item={item}
                        projectTitle={projectOf(item.environmentId, item.threadId)?.title ?? null}
                        environmentName={inbox.multiple ? inbox.name(item.environmentId) : null}
                        open={opener.isOpen(key)}
                        onOpenChange={(open) => opener.set(key, open)}
                      />
                    </li>
                  );
                })}
              </ul>
              {view.olderTotal > 0 ? (
                <Older inbox={inbox} opener={opener} projectOf={projectOf} />
              ) : null}
            </section>
          ) : null}
          {view.later.length + view.laterWork.length > 0 ? (
            <div className="pt-8">
              <Fold label={gt`For later`}>
                <ul>
                  <Questions inbox={inbox} opener={opener} items={view.later} laterIn={projectOf} />
                  {view.laterWork.map((work) => (
                    <li
                      key={`${work.environmentId}:${work.initiative ?? work.threads[0]?.threadId}`}
                    >
                      <LaterWorkRow
                        work={work}
                        projectTitle={
                          projectOf(work.environmentId, work.threads[0]?.threadId)?.title ?? null
                        }
                      />
                    </li>
                  ))}
                </ul>
              </Fold>
            </div>
          ) : null}
        </div>
      </div>
    </SidebarInset>
  );
}
