import { useAtom } from "@effect/atom-react";
import { Link, useLocation, useSearch } from "@tanstack/react-router";
import { olderAfterRead, soonestFirst } from "@t3tools/client-runtime/state/question-inbox-view";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Atom from "effect/reactivity/Atom";
import { plural, part, useGT } from "gt-react";
import { ChevronRightIcon, CircleCheckIcon, CircleHelpIcon } from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";
import { flushSync } from "react-dom";

import { ChiefQuestionsWaiting } from "~/components/chief/ChiefQuestionsWaiting";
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
import { AnsweredEarlier, QuestionRow } from "./QuestionRow";
import { READY_HASH } from "./readyHash";
import { ReadyRow } from "./ReadyRow";
import type { AnswerListener } from "./useQuestionAnswer";
import {
  type InboxQuestion,
  type InboxReadyItem,
  useQuestionInbox,
  questionKey,
} from "./useQuestionInbox";
import { useNeedsYouCount } from "./useNeedsYouCount";

type Inbox = ReturnType<typeof useQuestionInbox>;

/** One thread can have several older entries. */
const readyKey = (item: InboxReadyItem) =>
  `${item.environmentId}:${item.threadId}:${item.reportedAt}`;

const lastOpenAtoms = {
  questions: Atom.make<string | null>(null).pipe(Atom.keepAlive),
  ready: Atom.make<string | null>(null).pipe(Atom.keepAlive),
};

/** What was open when the person left the list, so that it is open when they are back from a chat. */
function useLastOpen(list: keyof typeof lastOpenAtoms) {
  return useAtom(lastOpenAtoms[list]);
}

/** The key of the one open item, and what a row needs to open or close itself. */
interface Opener {
  readonly isOpen: (key: string) => boolean;
  /** Whether it opened because the one before it was answered, so that a repeated press hits it. */
  readonly openedByItself: (key: string) => boolean;
  readonly set: (key: string, open: boolean) => void;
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
      inbox.withOlder.map(async (environmentId: EnvironmentId) => {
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

/** `dispatch` tells whether to name a missing or old dispatch, which only the questions need. */
function Problems({ inbox, dispatch }: { inbox: Inbox; dispatch: boolean }) {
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
      text: inbox.readable.includes(environmentId)
        ? gt`${{ name }} is offline. This is what was last seen there.`
        : gt`${{ name }} is offline, so its list can't be shown.`,
      retry: false,
    })),
    ...inbox.outdated.map((environmentId) => ({
      environmentId,
      text: gt`Update RuCode on ${{ name: inbox.name(environmentId) }} to see its questions`,
      retry: false,
    })),
    ...inbox.view.problems.flatMap(({ environmentId, status, asOf }) => {
      if (!dispatch && status !== "failed") return [];
      if (inbox.offline.some((machine) => machine.environmentId === environmentId)) return [];
      const name = inbox.name(environmentId);
      if (status === "dp-missing") {
        return { environmentId, text: gt`dispatch is not installed on ${{ name }}`, retry: false };
      }
      if (status === "dp-too-old") {
        return { environmentId, text: gt`dispatch on ${{ name }} is too old`, retry: false };
      }
      const failure =
        asOf === null
          ? gt`Couldn't read the questions on ${{ name }}`
          : gt`Couldn't refresh the questions on ${{ name }}`;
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
}

function groupByProject(
  questions: ReadonlyArray<InboxQuestion>,
  projectOf: ProjectOf,
): ReadonlyArray<Group> {
  const groups = new Map<string, Group>();
  for (const question of questions) {
    const project = projectOfQuestion(question, projectOf);
    const title = project?.title ?? question.initiative;
    const group = groups.get(title ?? "") ?? { title, project, questions: [] };
    groups.set(title ?? "", group);
    group.questions.push(question);
  }
  return [...groups.values()];
}

/** The last question answered or closed on this visit. */
interface Given {
  readonly question: InboxQuestion;
  readonly optionKey: string | null;
  /** Where it stood in its list. */
  readonly index: number;
  readonly later: boolean;
}

function Questions(props: {
  inbox: Inbox;
  opener: Opener;
  onAnswer: (question: InboxQuestion, event: Parameters<AnswerListener>[0]) => void;
  /** Set once it has left the list, where it then stands as answered. */
  given: Given | null;
  items: ReadonlyArray<InboxQuestion>;
  laterIn?: ProjectOf;
}) {
  const { inbox, opener } = props;
  return props.items.map((question) => {
    const key = questionKey(question);
    if (question === props.given?.question) {
      return (
        <li key={key}>
          <AnsweredEarlier question={question} optionKey={props.given.optionKey} />
        </li>
      );
    }
    return (
      <li key={key} data-question={question.id} data-inbox-item={key} className="group/item">
        <QuestionRow
          question={question}
          environmentName={inbox.multiple ? inbox.name(question.environmentId) : null}
          {...(props.laterIn
            ? {
                laterIn: projectOfQuestion(question, props.laterIn)?.title ?? question.initiative,
              }
            : {})}
          open={opener.isOpen(key)}
          digits={opener.isOpen(key) && !opener.openedByItself(key)}
          openedByItself={opener.openedByItself(key)}
          onOpenChange={(open) => opener.set(key, open)}
          onAnswer={(event) => props.onAnswer(question, event)}
        />
      </li>
    );
  });
}

/** The page around either list: its name and count, what could not be read, and the loading rows. */
function InboxPage(props: {
  inbox: Inbox;
  view: "needs-you" | "ready-to-try";
  title: string;
  count: string | null;
  children: ReactNode;
}) {
  const { inbox } = props;
  const gt = useGT();
  return (
    <SidebarInset
      {...workspaceAreaProps("needs-you", 1)}
      data-page={props.view}
      className="h-dvh min-h-0 overflow-hidden overscroll-y-none"
    >
      <WorkspacePageHeader electron={isElectron} reserveNativeControls={isElectron}>
        <div className="mx-auto flex w-full max-w-184 items-center gap-2 sm:px-6">
          <h1 className="truncate font-medium text-sm">{props.title}</h1>
          {props.count !== null && !inbox.skeleton ? (
            <span className="text-muted-foreground text-sm tabular-nums">{props.count}</span>
          ) : null}
        </div>
      </WorkspacePageHeader>
      <div className="topbar-scroll-fade scrollbar-gutter-both min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto w-full max-w-184 px-4 pt-2 pb-16 sm:px-6">
          <div>
            <Problems inbox={inbox} dispatch={props.view === "needs-you"} />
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
            <div
              role="status"
              aria-label={
                props.view === "needs-you" ? gt`Loading questions` : gt`Loading what is ready`
              }
              className="py-4"
            >
              {[0, 1, 2].map((index) => (
                <div key={index} className="flex h-9 items-center">
                  <Skeleton className={index === 1 ? "h-3.5 w-2/5" : "h-3.5 w-3/5"} />
                </div>
              ))}
            </div>
          ) : null}
          {props.children}
        </div>
      </div>
    </SidebarInset>
  );
}

const readEverything = (inbox: Inbox) =>
  inbox.read && inbox.loading.length === 0 && !inbox.failed && inbox.offline.length === 0;

function ReadyView() {
  const gt = useGT();
  const inbox = useQuestionInbox();
  const { view } = inbox;
  const projectOf = useProjectOf();
  // Undefined until the user opens or closes something; null keeps everything closed.
  const [chosen, setChosen] = useState<string | null>();

  const [marked, setMarked] = useState<string | null>(null);

  const ready = view.ready.filter((item) => item.doneAt === null);
  const shown = view.ready.filter((item) => item.doneAt === null || readyKey(item) === marked);
  const [lastOpen, setLastOpen] = useLastOpen("ready");
  const first = ready.find((item) => readyKey(item) === lastOpen) ?? ready[0];
  const openKey = chosen === undefined ? first && readyKey(first) : chosen;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps what is open for after this page is gone
  useEffect(() => {
    if (openKey !== undefined) setLastOpen(openKey);
  }, [openKey, setLastOpen]);
  const opener: Opener = {
    isOpen: (key) => key === openKey,
    openedByItself: () => false,
    set: (key, open) => setChosen(open ? key : null),
  };

  return (
    <InboxPage
      inbox={inbox}
      view="ready-to-try"
      title={gt`Ready to try`}
      count={ready.length > 0 ? `${ready.length}` : null}
    >
      {shown.length > 0 ? (
        <ul className="pt-2">
          {shown.map((item) => {
            const key = readyKey(item);
            return (
              <li key={key}>
                <ReadyRow
                  item={item}
                  projectTitle={projectOf(item.environmentId, item.threadId)?.title ?? null}
                  environmentName={inbox.multiple ? inbox.name(item.environmentId) : null}
                  open={opener.isOpen(key)}
                  onOpenChange={(open) => opener.set(key, open)}
                  onDone={() => setMarked(key)}
                />
              </li>
            );
          })}
        </ul>
      ) : null}
      {view.readyCount === 0 && readEverything(inbox) ? (
        <PageEmptyState
          className="py-16"
          icon={<CircleCheckIcon />}
          title={gt`Nothing to try right now`}
          description={gt`Finished work shows up here once you can try it.`}
        />
      ) : null}
      {view.olderTotal > 0 ? (
        <div className="pt-8">
          <Older inbox={inbox} opener={opener} projectOf={projectOf} />
        </div>
      ) : null}
    </InboxPage>
  );
}

/** What the list leaves out, and how the person can reach it. */
function MissingQuestions({ view }: { view: Inbox["view"] }) {
  const gt = useGT();
  const shown = view.questions.length;
  const total = view.questionTotal;
  const cut = total - shown;
  const count = view.unreadable;
  if (cut <= 0 && count === 0) return null;
  return (
    <p role="status" className="pt-3 pb-4 text-sm text-warning-foreground">
      {cut > 0
        ? gt`${plural(
            { count: total },
            {
              one: part`Showing ${{ shown }} of ${{ count: total }} question. Answer some to see the rest.`,
              other: part`Showing ${{ shown }} of ${{ count: total }} questions. Answer some to see the rest.`,
            },
          )}`
        : null}
      {cut > 0 && count > 0 ? " " : null}
      {count === 0
        ? null
        : shown > 0
          ? gt`${plural(
              { count },
              {
                one: part`Couldn't read ${{ count }} more. Ask a chat to list your open questions.`,
                other: part`Couldn't read ${{ count }} more. Ask a chat to list your open questions.`,
              },
            )}`
          : gt`${plural(
              { count },
              {
                one: part`Couldn't read ${{ count }} question. Ask a chat to list your open questions.`,
                other: part`Couldn't read ${{ count }} questions. Ask a chat to list your open questions.`,
              },
            )}`}
    </p>
  );
}

function QuestionsView() {
  const gt = useGT();
  const { chats, count, inbox } = useNeedsYouCount();
  const { view } = inbox;
  const projectOf = useProjectOf();
  const now = Date.parse(`${useNowMinute()}:00Z`);
  // Undefined until the user opens or closes something; null keeps everything closed.
  const [chosen, setChosen] = useState<string | null>();

  const [given, setGiven] = useState<Given | null>(null);
  const isListed = (list: ReadonlyArray<InboxQuestion>) =>
    given !== null &&
    list.some((question) => questionKey(question) === questionKey(given.question));
  const gone = isListed(view.questions) || isListed(view.later) ? null : given;

  const questions = soonestFirst(view.questions, now);
  const unanswered = questions.filter(
    ({ pending, progress }) => pending === null && progress?.status !== "recording",
  );
  const [lastOpen, setLastOpen] = useLastOpen("questions");
  const first = unanswered.find((question) => questionKey(question) === lastOpen) ?? unanswered[0];
  // Kept from here on, so that a question that arrives never opens under the person's hand.
  if (chosen === undefined && first !== undefined) setChosen(questionKey(first));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps what is open for after this page is gone
  useEffect(() => {
    if (chosen !== undefined) setLastOpen(chosen);
  }, [chosen, setLastOpen]);
  const [advancedTo, setAdvancedTo] = useState<string | null>(null);
  const opener: Opener = {
    isOpen: (key) => key === chosen,
    openedByItself: (key) => key === advancedTo,
    set: (key, open) => {
      setAdvancedTo(null);
      setChosen(open ? key : null);
    },
  };

  const withGone = (list: ReadonlyArray<InboxQuestion>, inLater: boolean) =>
    gone === null || gone.later !== inLater
      ? list
      : list.toSpliced(Math.max(0, gone.index), 0, gone.question);
  const groups = groupByProject(withGone(questions, false), projectOf);

  const answered = (
    question: InboxQuestion,
    event: Parameters<AnswerListener>[0],
    later = false,
  ) => {
    if (event.kind === "undone") return setGiven(null);
    const key = questionKey(question);
    const index = (later ? view.later : questions).findIndex((item) => questionKey(item) === key);
    const column = document.querySelector('[data-page="needs-you"]');
    const item = column?.querySelector(`[data-inbox-item="${CSS.escape(key)}"]`);
    const focused = document.activeElement;
    // The browser drops the focus of a pressed answer once its button is disabled.
    const hadFocus = focused === document.body || (item?.contains(focused) ?? false);
    // The next one down the page, and from the top again after the last.
    const listed = groups.flatMap((group) => group.questions);
    const from = listed.findIndex((item) => questionKey(item) === key) + 1;
    const next = [...listed.slice(from), ...listed.slice(0, from)].find(
      (item) => unanswered.includes(item) && questionKey(item) !== key,
    );
    flushSync(() => {
      setGiven({ question, optionKey: event.optionKey, index, later });
      const nextKey = questionKey(next ?? question);
      setAdvancedTo(nextKey);
      setChosen((current) => (current === key ? nextKey : current));
    });
    if (hadFocus) column?.querySelector<HTMLElement>("[aria-expanded=true]")?.focus();
  };

  const later = withGone(view.later, true);
  const nothingWaiting =
    chats.length === 0 &&
    view.questions.length === 0 &&
    view.unreadable === 0 &&
    readEverything(inbox);

  return (
    <InboxPage inbox={inbox} view="needs-you" title={gt`Needs you`} count={count}>
      {view.lastRefusal ? (
        <div className="pt-3 text-sm wrap-anywhere">
          <p>{gt`The “yes” you typed in chat was not used.`}</p>
          <p className="whitespace-pre-wrap text-muted-foreground">{view.lastRefusal.detail}</p>
        </div>
      ) : null}
      <ChiefQuestionsWaiting>
        <Button size="xs" variant="outline" render={<Link to="/chief" />}>
          {gt`Open Chief`}
        </Button>
      </ChiefQuestionsWaiting>
      <MissingQuestions view={view} />
      {!nothingWaiting && view.readyCount + view.olderTotal > 0 ? (
        <div className="pt-3">
          <Button size="xs" variant="outline" render={<Link to="/needs-you" hash={READY_HASH} />}>
            {gt`See what is ready to try`}
          </Button>
        </div>
      ) : null}
      {groups.map((group) => (
        <section key={group.title ?? ""} className="pt-6 first-of-type:pt-2">
          {group.title ? (
            <h2 className="flex h-8 items-center gap-2 text-muted-foreground text-xs">
              {group.project ? (
                <span aria-hidden className="contents">
                  <ProjectFavicon project={group.project} className="size-4 shrink-0" />
                </span>
              ) : null}
              <span className="truncate" dir={textDirection(group.title)}>
                {group.title}
              </span>
            </h2>
          ) : null}
          <ul>
            <Questions
              inbox={inbox}
              opener={opener}
              onAnswer={answered}
              given={gone}
              items={group.questions}
            />
          </ul>
        </section>
      ))}
      {chats.length > 0 ? (
        <section className="pt-6 first-of-type:pt-2">
          <h2 className="flex h-8 items-center text-muted-foreground text-xs">
            {gt`Chats waiting for you`}
          </h2>
          <ul>
            {chats.map((chat) => {
              const { environmentId, id } = chat.thread;
              return (
                <li key={`${environmentId}:${id}`}>
                  <ChatRow chat={chat} projectTitle={projectOf(environmentId, id)?.title ?? null} />
                </li>
              );
            })}
          </ul>
        </section>
      ) : null}
      {nothingWaiting ? (
        <PageEmptyState
          className="py-16"
          icon={<CircleCheckIcon />}
          title={gt`Nothing needs you right now`}
          description={gt`Questions from your agents show up here once you can answer them.`}
        >
          {view.readyCount + view.olderTotal > 0 ? (
            <Button variant="outline" render={<Link to="/needs-you" hash={READY_HASH} />}>
              {gt`See what is ready to try`}
            </Button>
          ) : null}
        </PageEmptyState>
      ) : null}
      {later.length + view.laterWork.length > 0 ? (
        <div className="pt-8">
          <Fold label={gt`Steps for later`}>
            <ul>
              <Questions
                inbox={inbox}
                opener={opener}
                onAnswer={(question, event) => answered(question, event, true)}
                given={gone}
                items={later}
                laterIn={projectOf}
              />
              {view.laterWork.map((work) => (
                <li key={`${work.environmentId}:${work.initiative ?? work.threads[0]?.threadId}`}>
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
    </InboxPage>
  );
}

/** One question by itself, as the link on a run's card opens it. */
function OneQuestionView({ only }: { only: string }) {
  const gt = useGT();
  const inbox = useQuestionInbox();
  const listed = [...inbox.view.questions, ...inbox.view.later].find(
    (question) => questionKey(question) === only,
  );
  const [given, setGiven] = useState<Pick<Given, "question" | "optionKey"> | null>(null);
  const [open, setOpen] = useState(true);
  // A link can outlive its question, and then the list is what there is to show.
  if (listed === undefined && given === null && readEverything(inbox)) return <QuestionsView />;

  return (
    <InboxPage inbox={inbox} view="needs-you" title={gt`Needs you`} count={null}>
      <ul className="pt-2">
        {listed ? (
          <li data-question={listed.id} data-inbox-item={only} className="group/item">
            <QuestionRow
              question={listed}
              environmentName={inbox.multiple ? inbox.name(listed.environmentId) : null}
              {...(inbox.view.later.includes(listed) ? { laterIn: listed.initiative } : {})}
              open={open}
              digits={open}
              openedByItself={false}
              onOpenChange={setOpen}
              onAnswer={(event) =>
                setGiven(
                  event.kind === "undone" ? null : { question: listed, optionKey: event.optionKey },
                )
              }
            />
          </li>
        ) : given ? (
          <li>
            <AnsweredEarlier question={given.question} optionKey={given.optionKey} />
          </li>
        ) : null}
      </ul>
      <div className="pt-6">
        <Button variant="outline" size="sm-touch" render={<Link to="/needs-you" />}>
          {gt`See everything that needs you`}
        </Button>
      </div>
    </InboxPage>
  );
}

/** Two lists behind one route, the second under the `#ready-to-try` hash. */
export function NeedsYouPage() {
  const ready = useLocation({ select: ({ hash }) => hash === READY_HASH });
  const only = useSearch({
    strict: false,
    select: (search) => ("question" in search ? search.question : undefined),
  });
  if (ready) return <ReadyView />;
  return only ? <OneQuestionView key={only} only={only} /> : <QuestionsView />;
}
