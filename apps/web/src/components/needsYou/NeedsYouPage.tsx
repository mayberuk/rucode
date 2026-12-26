import { olderAfterRead } from "@t3tools/client-runtime/state/question-inbox-view";
import type { EnvironmentId } from "@t3tools/contracts";
import { plural, part, useGT } from "gt-react";
import { ChevronRightIcon, CircleCheckIcon, CircleHelpIcon } from "lucide-react";
import { type ReactNode, useState } from "react";

import { PageEmptyState } from "~/components/PageEmptyState";
import { Button } from "~/components/ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "~/components/ui/collapsible";
import { SidebarInset } from "~/components/ui/sidebar";
import { Skeleton } from "~/components/ui/skeleton";
import { WorkspacePageHeader } from "~/components/WorkspacePageHeader";
import { isElectron } from "~/env";
import { useNowMinute } from "~/hooks/useNowMinute";
import { workspaceAreaProps } from "~/lib/workspaceFocus";
import { questionInboxEnvironment } from "~/state/questionInbox";
import { useAtomCommand } from "~/state/use-atom-command";

import { QuestionRow } from "./QuestionRow";
import { ReadyRow } from "./ReadyRow";
import { type InboxReadyItem, type InboxView, useQuestionInbox } from "./useQuestionInbox";

type Inbox = ReturnType<typeof useQuestionInbox>;

/** One thread can have several older entries. */
const readyKey = (item: InboxReadyItem) =>
  `${item.environmentId}:${item.threadId}:${item.reportedAt}`;

function Fold(props: { label: string; children: ReactNode; onOpen?: () => void }) {
  return (
    <Collapsible onOpenChange={(open) => (open ? props.onOpen?.() : undefined)}>
      <CollapsibleTrigger className="group flex min-h-9 items-center gap-1 rounded-md font-medium text-muted-foreground text-xs outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring pointer-coarse:min-h-11">
        <ChevronRightIcon aria-hidden className="size-3.5 group-data-panel-open:rotate-90" />
        {props.label}
      </CollapsibleTrigger>
      <CollapsiblePanel>{props.children}</CollapsiblePanel>
    </Collapsible>
  );
}

function Older({ inbox }: { inbox: Inbox }) {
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
      <ul className="divide-y divide-border">
        {older.items.map((item) => (
          <ReadyRow
            key={readyKey(item)}
            item={item}
            environmentName={inbox.multiple ? inbox.name(item.environmentId) : null}
            older
          />
        ))}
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
      const age = asOf === null ? null : lastRead(asOf);
      return {
        environmentId,
        text:
          age === null
            ? gt`Couldn't read the questions on ${{ name }}`
            : inbox.multiple
              ? `${name}: ${age}`
              : age,
        retry: true,
      };
    }),
  ];
  return lines.map((line) => (
    <div
      key={`${line.environmentId}:${line.text}`}
      role="status"
      className="flex flex-wrap items-center gap-2 pt-3 text-sm text-warning-foreground"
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

function Questions({ inbox, items }: { inbox: Inbox; items: InboxView["questions"] }) {
  return (
    <ul className="divide-y divide-border">
      {items.map((question) => (
        <QuestionRow
          key={`${question.environmentId}:${question.id}`}
          question={question}
          environmentName={inbox.multiple ? inbox.name(question.environmentId) : null}
        />
      ))}
    </ul>
  );
}

export function NeedsYouPage() {
  const gt = useGT();
  const inbox = useQuestionInbox();
  const { view } = inbox;
  const ready = view.ready.filter((item) => item.doneAt === null);
  const { coordinator, agents } = view.notCounted;
  const nothingWaiting =
    view.questions.length === 0 &&
    inbox.read &&
    inbox.loading.length === 0 &&
    !inbox.problems.some((problem) => problem.status === "failed");

  return (
    <SidebarInset
      {...workspaceAreaProps("needs-you", 1)}
      data-page="needs-you"
      className="h-dvh min-h-0 overflow-hidden overscroll-y-none"
    >
      <WorkspacePageHeader electron={isElectron} reserveNativeControls={isElectron}>
        <div className="mx-auto flex w-full max-w-184 items-center gap-2">
          <CircleHelpIcon aria-hidden className="size-4 shrink-0 text-warning-foreground" />
          <h1 className="truncate font-medium text-sm">{gt`Needs you`}</h1>
          {inbox.readable.length > 0 ? (
            <span className="text-muted-foreground text-xs tabular-nums">{view.needsYou}</span>
          ) : null}
        </div>
      </WorkspacePageHeader>
      <div className="scrollbar-gutter-both min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto w-full max-w-184 px-4 pb-10 sm:px-6">
          <Problems inbox={inbox} />
          {inbox.noEnvironment ? (
            <PageEmptyState
              className="py-16"
              icon={<CircleHelpIcon />}
              title={gt`No environment connected`}
              description={gt`Connect an environment to see what needs you.`}
            />
          ) : null}
          {inbox.skeleton ? (
            <div role="status" aria-label={gt`Loading questions`} className="py-2">
              {[0, 1, 2].map((index) => (
                <div key={index} className="space-y-2 py-4">
                  <Skeleton className={index === 1 ? "h-3.5 w-2/5" : "h-3.5 w-3/5"} />
                  <Skeleton className="h-3 w-32" />
                </div>
              ))}
            </div>
          ) : null}
          {view.lastRefusal ? (
            <p className="pt-3 text-destructive-foreground text-sm whitespace-pre-wrap wrap-anywhere">
              {view.lastRefusal.detail}
            </p>
          ) : null}
          <Questions inbox={inbox} items={view.questions} />
          {nothingWaiting ? <p className="py-6 text-sm">{gt`Nothing needs you`}</p> : null}
          {view.parked.length > 0 ? (
            <Fold label={`${gt`Ran out of time`} ${view.parked.length}`}>
              <Questions inbox={inbox} items={view.parked} />
            </Fold>
          ) : null}
          {ready.length > 0 || view.olderTotal > 0 ? (
            <section id="ready-to-try" className="pt-8">
              <div className="flex items-center gap-2 text-muted-foreground">
                <CircleCheckIcon aria-hidden className="size-4 shrink-0" />
                <h2 className="font-medium text-xs">{gt`Ready to try`}</h2>
                <span className="text-xs tabular-nums">{view.readyCount}</span>
              </div>
              <ul className="divide-y divide-border">
                {ready.map((item) => (
                  <ReadyRow
                    key={readyKey(item)}
                    item={item}
                    environmentName={inbox.multiple ? inbox.name(item.environmentId) : null}
                  />
                ))}
              </ul>
              {view.olderTotal > 0 ? <Older inbox={inbox} /> : null}
            </section>
          ) : null}
          {coordinator + agents > 0 ? (
            <p className="pt-8 text-muted-foreground text-xs">
              {gt`Not counted: ${{ coordinator }} with the coordinator, ${{ agents }} between agents.`}
            </p>
          ) : null}
        </div>
      </div>
    </SidebarInset>
  );
}
