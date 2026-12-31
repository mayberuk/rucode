import { formatRelativeTimeLabel } from "@t3tools/client-runtime/relative-time";
import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  deriveThreadRecapFacts,
  recapAwayLabelInput,
  shouldOfferThreadRecap,
  type ThreadRecapFact,
  type ThreadRecapVcsStatus,
} from "@t3tools/client-runtime/state/thread-recap";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ThreadRecap } from "@t3tools/contracts/threadRecap";
import { formatModelSlugName } from "@t3tools/shared/model";
import { Link } from "@tanstack/react-router";
import * as Atom from "effect/reactivity/Atom";
import { part, plural, useGT, useMessages } from "gt-react";
import {
  BotIcon,
  CheckIcon,
  CircleAlertIcon,
  CircleCheckIcon,
  CircleStopIcon,
  CircleXIcon,
  ClockIcon,
  FileDiffIcon,
  GitBranchIcon,
  HistoryIcon,
  LoaderIcon,
  MessageCircleQuestionIcon,
  RefreshCwIcon,
  ScrollTextIcon,
  XIcon,
} from "lucide-react";
import { memo, useContext, useState } from "react";

import { useNowMinute } from "~/hooks/useNowMinute";
import { useClientSettings } from "~/hooks/useSettings";
import { useThreadShell } from "~/state/entities";
import {
  closeThreadRecap,
  generateThreadRecap,
  openThreadRecap,
  threadRecapAtom,
  threadRecapNewMessageCountAtom,
  threadRecapVcsStatusAtom,
  writeThreadRecap,
  type ThreadRecapFailure,
  type ThreadRecapMemo,
} from "~/state/threadRecap";
import { vcsEnvironment } from "~/state/vcs";
import { formatElapsedDurationLabel } from "~/timestampFormat";
import { PullRequestGlyph } from "../pullRequest/pullRequestIcons";
import { Badge } from "../ui/badge";
import { Button, InlineButton } from "../ui/button";
import { ComposerBanner } from "./ComposerBanner";

const NO_VCS_STATUS = Atom.make<ThreadRecapVcsStatus | null>(null);

const MINUTE_MS = 60_000;

/** The visit watermark as it stood when this thread opened, before the visit tracker moves it. */
interface OpenedVisit {
  readonly threadKey: string;
  readonly previousVisitAt: string | null | undefined;
  readonly returnedAtMs: number;
  readonly dismissed: boolean;
}

function useThreadRecapBanner(threadRef: ScopedThreadRef) {
  const registry = useContext(RegistryContext);
  const shell = useThreadShell(threadRef);
  const threadKey = scopedThreadKey(threadRef);
  // The minute tick is UTC without a zone suffix, which Date.parse would read as local time.
  const nowMs = Date.parse(`${useNowMinute()}Z`);
  const [visit, setVisit] = useState<OpenedVisit | null>(null);
  if (shell !== null && visit?.threadKey !== threadKey) {
    setVisit({
      threadKey,
      previousVisitAt: shell.lastVisitedAt,
      // The minute tick rounds down, so count a run that finished earlier in this minute as before the return.
      returnedAtMs: nowMs + MINUTE_MS - 1,
      dismissed: false,
    });
  }
  const offerAfter = useClientSettings((settings) => settings.threadRecapOfferAfter);
  const canGenerate = useAtomValue(generateThreadRecap.permissionAtom(threadRef.environmentId));
  const memo = useAtomValue(threadRecapAtom(threadKey));
  const opened = visit?.threadKey === threadKey ? visit : null;
  const offered =
    shell !== null &&
    opened !== null &&
    !opened.dismissed &&
    canGenerate &&
    shouldOfferThreadRecap({
      previousVisitAt: opened.previousVisitAt,
      latestRunCompletedAt: shell.latestRun?.completedAt ?? null,
      now: opened.returnedAtMs,
      offerAfter,
    });
  const dismiss = () =>
    setVisit((current) => (current === null ? current : { ...current, dismissed: true }));

  return {
    shell,
    memo,
    nowMs,
    canGenerate,
    previousVisitAt: opened?.previousVisitAt,
    returnedAtMs: opened?.returnedAtMs ?? nowMs,
    offered,
    open: () => openThreadRecap(registry, threadRef),
    rewrite: () => void writeThreadRecap(registry, threadRef),
    dismiss,
    close: () => {
      closeThreadRecap(registry, threadRef);
      dismiss();
    },
  };
}

/**
 * The recap offer above the composer when the user comes back to a thread, and the card it opens:
 * live facts from RuCode's own state, and a summary a text model writes on request.
 */
export const ThreadRecapCard = memo(function ThreadRecapCard({
  threadRef,
  gitCwd,
}: {
  threadRef: ScopedThreadRef;
  gitCwd: string | null;
}) {
  const banner = useThreadRecapBanner(threadRef);
  const { shell, memo: recap } = banner;
  if (shell === null) return null;
  if (recap.open) {
    return (
      <RecapCard
        key={scopedThreadKey(threadRef)}
        threadRef={threadRef}
        shell={shell}
        memo={recap}
        cwd={shell.worktreePath ?? gitCwd}
        nowMs={banner.nowMs}
        canGenerate={banner.canGenerate}
        onRewrite={banner.rewrite}
        onClose={banner.close}
      />
    );
  }
  if (!banner.offered) return null;
  return (
    <RecapOffer
      shell={shell}
      previousVisitAt={banner.previousVisitAt ?? null}
      returnedAtMs={banner.returnedAtMs}
      onOpen={banner.open}
      onDismiss={banner.dismiss}
    />
  );
});

function AwayTitle({ awayMs }: { awayMs: number | null }) {
  const gt = useGT();
  if (awayMs === null) return gt`You haven't read this thread yet`;
  const minutes = Math.floor(awayMs / MINUTE_MS);
  if (minutes < 60) {
    return gt`${plural(
      { count: minutes },
      {
        one: part`You were away ${{ count: minutes }} minute`,
        other: part`You were away ${{ count: minutes }} minutes`,
      },
    )}`;
  }
  const hours = Math.floor(minutes / 60);
  if (hours < 24) {
    return gt`${plural(
      { count: hours },
      {
        one: part`You were away ${{ count: hours }} hour`,
        other: part`You were away ${{ count: hours }} hours`,
      },
    )}`;
  }
  const days = Math.floor(hours / 24);
  return gt`${plural(
    { count: days },
    {
      one: part`You were away ${{ count: days }} day`,
      other: part`You were away ${{ count: days }} days`,
    },
  )}`;
}

function RecapOffer({
  shell,
  previousVisitAt,
  returnedAtMs,
  onOpen,
  onDismiss,
}: {
  shell: EnvironmentThreadShell;
  previousVisitAt: string | null;
  returnedAtMs: number;
  onOpen: () => void;
  onDismiss: () => void;
}) {
  const gt = useGT();
  const completedAt = shell.latestRun?.completedAt ?? null;
  const ranSinceVisit =
    previousVisitAt !== null &&
    completedAt !== null &&
    Date.parse(completedAt) > Date.parse(previousVisitAt);
  const dismissLabel = gt`Not now`;
  return (
    <ComposerBanner.Attachment>
      <ComposerBanner.Root role="region" aria-label={gt`Thread recap`} density="comfortable">
        <ComposerBanner.Row layout="wrap-actions">
          <ComposerBanner.Icon className="h-(--composer-banner-icon-column) self-start">
            <HistoryIcon />
          </ComposerBanner.Icon>
          <ComposerBanner.Content className="items-baseline whitespace-nowrap">
            <span className="min-w-0 truncate font-medium leading-7 sm:leading-6">
              <AwayTitle awayMs={recapAwayLabelInput({ previousVisitAt, now: returnedAtMs })} />
            </span>
            {ranSinceVisit ? (
              <>
                <ComposerBanner.Separator />
                <span className="w-0 min-w-0 grow truncate text-muted-foreground @max-[400px]:sr-only">
                  {gt`a run finished since`}
                </span>
              </>
            ) : null}
          </ComposerBanner.Content>
          <ComposerBanner.Actions className="min-w-14 sm:min-w-12">
            <Button size="xs" variant="outline" onClick={onOpen}>
              {gt({ context: "verb, writes a short summary of the thread" })`Recap`}
            </Button>
            <ComposerBanner.Dismiss aria-label={dismissLabel} onClick={onDismiss} />
          </ComposerBanner.Actions>
        </ComposerBanner.Row>
      </ComposerBanner.Root>
    </ComposerBanner.Attachment>
  );
}

function RecapCard({
  threadRef,
  shell,
  memo,
  cwd,
  nowMs,
  canGenerate,
  onRewrite,
  onClose,
}: {
  threadRef: ScopedThreadRef;
  shell: EnvironmentThreadShell;
  memo: ThreadRecapMemo;
  cwd: string | null;
  nowMs: number;
  canGenerate: boolean;
  onRewrite: () => void;
  onClose: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const count = useAtomValue(threadRecapNewMessageCountAtom(scopedThreadKey(threadRef)));
  const vcs = useAtomValue(
    cwd === null
      ? NO_VCS_STATUS
      : threadRecapVcsStatusAtom(
          vcsEnvironment.status({ environmentId: threadRef.environmentId, input: { cwd } }),
        ),
  );
  const facts = deriveThreadRecapFacts(shell, vcs);
  const recap = memo.result;
  const loading = memo.status === "loading";
  const error = memo.status === "error" ? memo.error : null;
  const behind = count > 0;
  const updating = loading && recap !== null;
  const [hasUpdated, setHasUpdated] = useState(false);
  if (updating && !hasUpdated) setHasUpdated(true);
  const age = recap === null ? "" : formatRelativeTimeLabel(recap.generatedAt, messages, nowMs);
  let status = age;
  if (updating) {
    status = behind
      ? gt`${plural(
          { count },
          {
            one: part`Updating with ${{ count }} new message…`,
            other: part`Updating with ${{ count }} new messages…`,
          },
        )}`
      : gt`Updating…`;
  } else if (behind) {
    status = gt`${plural(
      { count },
      {
        one: part`${{ age }}, ${{ count }} new message since`,
        other: part`${{ age }}, ${{ count }} new messages since`,
      },
    )}`;
  }
  let announcement = "";
  if (updating) announcement = status;
  else if (hasUpdated && memo.status === "ready") announcement = gt`Recap updated`;
  const rewriteLabel = gt`Write it again`;
  const closeLabel = gt`Close the recap`;

  return (
    <ComposerBanner.Attachment>
      <ComposerBanner.Root role="region" aria-label={gt`Thread recap`} density="comfortable">
        <ComposerBanner.Row layout="wrap-actions">
          <ComposerBanner.Icon className="h-(--composer-banner-icon-column) self-start">
            <ScrollTextIcon />
          </ComposerBanner.Icon>
          <ComposerBanner.Content className="items-baseline">
            <span className="max-w-1/2 shrink-0 font-medium wrap-anywhere">
              {gt({ context: "noun, title of the card that summarizes the thread" })`Recap`}
            </span>
            {recap !== null ? (
              <>
                <ComposerBanner.Separator />
                <span className="min-w-0 text-muted-foreground wrap-anywhere">{status}</span>
              </>
            ) : null}
            {/* Stays mounted: screen readers miss a live region added along with its text. */}
            <span role="status" className="sr-only">
              {announcement}
            </span>
          </ComposerBanner.Content>
          <ComposerBanner.Actions className="min-w-14 sm:min-w-12">
            {behind ? (
              <Button
                size="xs"
                variant="outline"
                disabled={!canGenerate}
                aria-disabled={loading || undefined}
                onClick={loading ? undefined : onRewrite}
              >
                {gt({ context: "verb, writes an updated thread recap" })`Update`}
              </Button>
            ) : (
              <Button
                size="icon-xs"
                variant="ghost"
                aria-label={rewriteLabel}
                disabled={!canGenerate}
                aria-disabled={loading || undefined}
                onClick={loading ? undefined : onRewrite}
              >
                <RefreshCwIcon className="size-3.5" />
              </Button>
            )}
            <ComposerBanner.Dismiss aria-label={closeLabel} onClick={onClose} />
          </ComposerBanner.Actions>
        </ComposerBanner.Row>
        <ComposerBanner.Body className="pe-3">
          {recap !== null && error !== null ? (
            <div className="mb-2 pt-0.5">
              <div role="alert">
                <p className="flex items-start gap-1.5 text-destructive-foreground">
                  <CircleAlertIcon aria-hidden className="size-3.5 flex-none" />
                  <UpdateFailedSentence generatedAt={recap.generatedAt} nowMs={nowMs} />
                </p>
                {error.reason === "failed" && error.detail.length > 0 ? (
                  // The detail can be a CLI's whole stderr, which would push the header off screen.
                  <ComposerBanner.Scroll className="mt-1 max-h-[4lh]">
                    <p className="ps-5 text-muted-foreground wrap-anywhere">{error.detail}</p>
                  </ComposerBanner.Scroll>
                ) : null}
              </div>
              {error.reason === "no-model" ? (
                <div className="mt-1 ps-5">
                  <InlineButton
                    className="[--inline-button-white-space:normal]"
                    render={<Link to="/settings/providers" />}
                  >
                    {gt`Choose a model in Settings`}
                  </InlineButton>
                </div>
              ) : null}
            </div>
          ) : null}
          <ComposerBanner.Scroll className="max-h-[min(18.5rem,40dvh)]">
            <div className="pt-0.5 pb-1.5">
              {facts.length > 0 ? (
                <ul aria-label={gt`Thread state now`} className="flex flex-wrap gap-x-3.5 gap-y-1">
                  {facts.map((fact) => (
                    <FactItem key={fact.kind} fact={fact} nowMs={nowMs} />
                  ))}
                </ul>
              ) : null}
              <div role="separator" className="my-2.5 h-px bg-border" />
              <div aria-busy={loading && recap === null}>
                {recap !== null ? (
                  <RecapSummary recap={recap} />
                ) : loading ? (
                  <RecapLoading />
                ) : error !== null ? (
                  <RecapFailure
                    reason={error.reason}
                    detail={error.detail}
                    canGenerate={canGenerate}
                    onRetry={onRewrite}
                  />
                ) : null}
              </div>
            </div>
          </ComposerBanner.Scroll>
        </ComposerBanner.Body>
      </ComposerBanner.Root>
    </ComposerBanner.Attachment>
  );
}

function UpdateFailedSentence({ generatedAt, nowMs }: { generatedAt: string; nowMs: number }) {
  const gt = useGT();
  const messages = useMessages();
  // Held at the failure: a screen reader re-reads the whole alert whenever its text changes.
  const [failedAtMs] = useState(nowMs);
  const age = formatRelativeTimeLabel(generatedAt, messages, failedAtMs);
  return <span>{gt`Couldn't update. This is the recap from ${{ age }}.`}</span>;
}

const FACT_CLASS =
  "inline-flex items-center gap-1.5 whitespace-nowrap text-foreground/80 tabular-nums [&>svg]:size-3.5 [&>svg]:flex-none [&>svg]:text-muted-foreground";

function FactItem({ fact, nowMs }: { fact: ThreadRecapFact; nowMs: number }) {
  const gt = useGT();
  const messages = useMessages();
  switch (fact.kind) {
    case "run": {
      if (fact.state === "running") {
        return (
          <li className={FACT_CLASS}>
            <LoaderIcon />
            {fact.at === null
              ? gt`Running now`
              : gt`Running now · ${{ duration: formatElapsedDurationLabel(fact.at, nowMs, messages) }}`}
          </li>
        );
      }
      const age = fact.at === null ? "" : formatRelativeTimeLabel(fact.at, messages, nowMs);
      return (
        <li className={FACT_CLASS}>
          {fact.state === "failed" ? (
            <CircleXIcon />
          ) : fact.state === "stopped" ? (
            <CircleStopIcon />
          ) : (
            <CircleCheckIcon />
          )}
          {fact.state === "failed"
            ? gt`Last run failed ${{ age }}`
            : fact.state === "stopped"
              ? gt`Last run stopped ${{ age }}`
              : gt`Last run finished ${{ age }}`}
        </li>
      );
    }
    case "waiting":
      return (
        <li
          className={`${FACT_CLASS} font-medium text-warning-foreground [&>svg]:text-warning-foreground`}
        >
          <MessageCircleQuestionIcon />
          {gt`Waiting for your answer`}
        </li>
      );
    case "branch":
      return (
        <li className={FACT_CLASS}>
          <GitBranchIcon />
          <span className="font-mono">{fact.branch}</span>
        </li>
      );
    case "changes":
      return (
        <li className={FACT_CLASS}>
          <FileDiffIcon />
          {gt`${plural(
            { count: fact.fileCount },
            {
              one: part`${{ count: fact.fileCount }} file not committed`,
              other: part`${{ count: fact.fileCount }} files not committed`,
            },
          )}`}
          <span className="text-success-foreground">+{fact.insertions}</span>
          <span className="text-destructive-foreground">−{fact.deletions}</span>
        </li>
      );
    case "pullRequest": {
      const Glyph =
        fact.state === "merged"
          ? PullRequestGlyph.merged
          : fact.state === "closed"
            ? PullRequestGlyph.closed
            : fact.isDraft
              ? PullRequestGlyph.draft
              : PullRequestGlyph.pullRequest;
      return (
        <li className={FACT_CLASS}>
          <Glyph />
          <span>#{fact.number}</span>
          {fact.state === "merged" ? (
            <Badge variant="secondary">{gt({ context: "pull request state" })`Merged`}</Badge>
          ) : fact.state === "closed" ? (
            <Badge variant="secondary">{gt({ context: "pull request state" })`Closed`}</Badge>
          ) : fact.isDraft ? (
            <Badge variant="secondary">{gt({ context: "pull request state" })`Draft`}</Badge>
          ) : null}
          {fact.checks === "passing" ? (
            <span className="inline-flex items-center gap-1 text-success-foreground">
              <CheckIcon aria-hidden className="size-3.5" />
              {gt`Checks passing`}
            </span>
          ) : fact.checks === "failing" ? (
            <span className="inline-flex items-center gap-1 text-destructive-foreground">
              <XIcon aria-hidden className="size-3.5" />
              {gt`Checks failing`}
            </span>
          ) : fact.checks === "pending" ? (
            <span className="inline-flex items-center gap-1 text-muted-foreground">
              <ClockIcon aria-hidden className="size-3.5" />
              {gt`Checks running`}
            </span>
          ) : null}
        </li>
      );
    }
    case "helpers":
      return (
        <li className={FACT_CLASS}>
          <BotIcon />
          {gt`${plural(
            { count: fact.count },
            {
              one: part`${{ count: fact.count }} helper still running`,
              other: part`${{ count: fact.count }} helpers still running`,
            },
          )}`}
        </li>
      );
  }
}

function RecapLoading() {
  const gt = useGT();
  return (
    <div className="grid gap-2">
      <div className="h-2.5 w-[92%] rounded-sm bg-muted-foreground/15" />
      <div className="h-2.5 w-[78%] rounded-sm bg-muted-foreground/15" />
      <div className="h-2.5 w-[54%] rounded-sm bg-muted-foreground/15" />
      <div role="status" className="mt-0.5 inline-flex items-center gap-1.5 text-muted-foreground">
        <LoaderIcon aria-hidden className="size-3.5" />
        {gt`Writing a recap…`}
      </div>
    </div>
  );
}

function RecapFailure({
  reason,
  detail,
  canGenerate,
  onRetry,
}: {
  reason: ThreadRecapFailure["reason"];
  detail: string;
  canGenerate: boolean;
  onRetry: () => void;
}) {
  const gt = useGT();
  if (reason === "no-messages") {
    return (
      <p role="status" className="text-muted-foreground">
        {gt`There's nothing to recap yet.`}
      </p>
    );
  }
  return (
    <div role="alert" className="grid gap-1.5">
      <p className="flex items-start gap-1.5 text-sm text-destructive-foreground">
        <CircleAlertIcon aria-hidden className="mt-1 size-3.5 flex-none" />
        <span className="min-w-0">
          {reason === "no-model"
            ? gt`Couldn't write a recap: no text model is available.`
            : gt`Couldn't write a recap.`}
        </span>
      </p>
      {reason === "failed" && detail.length > 0 ? (
        <p className="ps-5 text-muted-foreground wrap-anywhere">{detail}</p>
      ) : null}
      <div className="flex flex-wrap items-center gap-2 ps-5">
        <Button size="xs" variant="outline" disabled={!canGenerate} onClick={onRetry}>
          {gt`Try again`}
        </Button>
        {reason === "no-model" ? (
          <Button size="xs" variant="link" render={<Link to="/settings/providers" />}>
            {gt`Choose a model in Settings`}
          </Button>
        ) : null}
      </div>
    </div>
  );
}

function RecapSummary({ recap }: { recap: ThreadRecap }) {
  const gt = useGT();
  const skipped = recap.includedMessageCount < recap.totalMessageCount;
  const model = formatModelSlugName(recap.modelSelection.model);
  return (
    <div className="text-sm text-foreground/90">
      <p>{recap.about}</p>
      {recap.decided.length > 0 ? (
        <>
          <h3 className="mt-2.5 text-xs font-medium text-muted-foreground">
            {gt({ context: "heading, what the thread settled on" })`Decided`}
          </h3>
          <ul className="mt-0.5 list-disc ps-4.5 marker:text-muted-foreground">
            {recap.decided.map((item, index) => (
              // oxlint-disable-next-line react/no-array-index-key -- model-written bullets can repeat, and the list is replaced whole
              <li key={index}>{item}</li>
            ))}
          </ul>
        </>
      ) : null}
      {recap.open.length > 0 ? (
        <>
          <h3 className="mt-2.5 text-xs font-medium text-muted-foreground">
            {gt({ context: "heading, questions the thread has not settled" })`Open`}
          </h3>
          <ul className="mt-0.5 list-disc ps-4.5 marker:text-muted-foreground">
            {recap.open.map((item, index) => (
              // oxlint-disable-next-line react/no-array-index-key -- model-written bullets can repeat, and the list is replaced whole
              <li key={index}>{item}</li>
            ))}
          </ul>
        </>
      ) : null}
      {recap.lastAsk || recap.lastReply ? (
        <dl className="mt-2.5 grid grid-cols-[auto_minmax(0,1fr)] items-baseline gap-x-2">
          {recap.lastAsk ? (
            <>
              <dt className="text-xs font-medium text-muted-foreground">{gt`You asked`}</dt>
              <dd className="wrap-anywhere">{recap.lastAsk}</dd>
            </>
          ) : null}
          {recap.lastReply ? (
            <>
              <dt className="text-xs font-medium text-muted-foreground">{gt`Agent replied`}</dt>
              <dd className="wrap-anywhere">{recap.lastReply}</dd>
            </>
          ) : null}
        </dl>
      ) : null}
      <p className="mt-2.5 text-2xs/4 text-muted-foreground">
        {skipped
          ? gt`Written by ${{ model }} from ${{ count: recap.includedMessageCount }} of ${{ total: recap.totalMessageCount }} messages. Earlier messages skipped.`
          : gt`Written by ${{ model }} from the whole thread.`}
      </p>
    </div>
  );
}
