import type { PullRequestContextMetadata } from "@t3tools/contracts/composerContext";
import {
  changeRequestSigil,
  sourceControlClients,
} from "@t3tools/client-runtime/source-control-clients";
import { useGT, useMessages, select } from "gt-react";
import { ArrowRightIcon } from "lucide-react";

import { cn } from "~/lib/utils";

import { changeRequestTermKind } from "./pullRequest/changeRequestTerm";
import { resolvePullRequestState } from "./pullRequest/pullRequestPresentation";

export function PullRequestContextDetails({
  metadata,
}: {
  metadata: Pick<PullRequestContextMetadata, "url" | "number" | "title" | "state" | "isDraft"> & {
    /** Absent when an older server read the change request. */
    readonly headBranch?: string | undefined;
    readonly baseBranch?: string | undefined;
  };
}) {
  const gt = useGT();
  const messages = useMessages();
  const state = resolvePullRequestState(metadata, messages);
  // A context chip carries the change request's URL alone, so the URL names its host.
  const host =
    sourceControlClients.findByChangeRequestUrl(metadata.url) ??
    sourceControlClients.get(undefined);
  const term = changeRequestTermKind(host.changeRequest);
  const number = `${changeRequestSigil(host.kind)}${metadata.number}`;
  return (
    <div className="max-w-80 space-y-1 overflow-hidden py-0.5 text-left">
      <div className="flex items-center gap-1.5 text-xs font-medium">
        <state.Icon className={cn("size-3.5 shrink-0", state.toneClassName)} />
        <span className="text-foreground">
          {gt`${select(
            { term },
            {
              mr: "Merge request",
              cr: "Change request",
              other: "Pull request",
            },
          )} ${{ number }}`}
        </span>
        <span className={state.toneClassName}>{state.label}</span>
      </div>
      <div className="wrap-break-word text-foreground">{metadata.title}</div>
      {metadata.headBranch && metadata.baseBranch ? (
        <div className="flex min-w-0 items-center gap-1 text-secondary-label text-3xs">
          <code className="truncate">{metadata.headBranch}</code>
          <ArrowRightIcon className="size-3 shrink-0" aria-hidden="true" />
          <code className="truncate">{metadata.baseBranch}</code>
        </div>
      ) : null}
    </div>
  );
}
