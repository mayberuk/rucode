import type { ComposerLinkLabel } from "@t3tools/client-runtime/composer-editor/link-labels";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { PullRequestCheckStatus } from "@t3tools/contracts/pullRequest";
import { msg, useGT, useMessages } from "gt-react";
import {
  CircleCheckIcon,
  CircleDashedIcon,
  CircleDotIcon,
  CircleSlashIcon,
  CircleXIcon,
  GitCommitHorizontalIcon,
  type LucideIcon,
  Slack,
  TicketIcon,
} from "lucide-react";
import type { ComponentProps, MouseEvent, ReactNode } from "react";

import { usePullRequestPreviewTarget } from "~/lib/openPullRequestLink";
import { pullRequestEnvironment } from "~/state/pullRequests";
import { useEnvironmentQuery } from "~/state/query";

import { openContextMenuFromKeyboard } from "../../contextMenuSource";
import { ContextChip, ContextChipLabel, type ContextChipKind } from "../ContextChip";
import { PULL_REQUEST_CHIP_KINDS } from "../contextChipParts";
import { PullRequestContextDetails } from "../PullRequestContextDetails";
import { PULL_REQUEST_STATE_PRESENTATION, PullRequestGlyph } from "../pullRequest/pullRequestIcons";
import { PullRequestLinkPreview } from "../pullRequest/PullRequestLinkPreview";
import { SlackContextChip } from "../slack/mention/SlackContextChip";
import { useSlackChannelName } from "../slack/mention/useSlackMentionables";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

interface LinkLabelChipProps {
  readonly label: ComposerLinkLabel;
  readonly environmentId: EnvironmentId | null;
  readonly projectId: ProjectId | undefined;
  readonly copyMarkdown?: string | undefined;
  /** Prevents the link's own navigation when it opens the address in the app. */
  readonly onOpen?: ((event: MouseEvent<HTMLElement>, url: string) => void) | undefined;
  readonly onContextMenu?: ((event: MouseEvent<HTMLElement>, url: string) => void) | undefined;
}

type LabelOfKind<Kind extends ComposerLinkLabel["kind"]> = LinkLabelChipProps & {
  readonly label: Extract<ComposerLinkLabel, { kind: Kind }>;
};

const RESTING_LABELS = {
  "change-request": { kind: "pull-request", Icon: PullRequestGlyph.pullRequest },
  commit: { kind: "mention", Icon: GitCommitHorizontalIcon },
  pipeline: { kind: "neutral", Icon: CircleDashedIcon },
  ticket: { kind: "citation", Icon: TicketIcon },
  "slack-person": { kind: "slack", Icon: Slack },
  "slack-channel": { kind: "slack", Icon: Slack },
} as const satisfies Record<
  ComposerLinkLabel["kind"],
  { kind: ContextChipKind; Icon: PullRequestChipIcon }
>;
type PullRequestChipIcon = LucideIcon | (typeof PullRequestGlyph)["pullRequest"];

const PIPELINE_PRESENTATION = {
  success: { kind: "pr-open", Icon: CircleCheckIcon, text: msg("Pipeline passed") },
  failure: { kind: "pr-closed", Icon: CircleXIcon, text: msg("Pipeline failed") },
  pending: { kind: "neutral", Icon: CircleDotIcon, text: msg("Pipeline running") },
  cancelled: { kind: "neutral", Icon: CircleSlashIcon, text: msg("Pipeline canceled") },
  skipped: { kind: "neutral", Icon: CircleSlashIcon, text: msg("Pipeline skipped") },
  neutral: { kind: "neutral", Icon: CircleDotIcon, text: msg("Pipeline waiting") },
  "action-required": { kind: "neutral", Icon: CircleDotIcon, text: msg("Pipeline waiting") },
} as const satisfies Record<
  PullRequestCheckStatus,
  { kind: ContextChipKind; Icon: LucideIcon; text: string }
>;

/** A label whose text keeps its full address, in the composer and in sent messages. */
export function LinkLabelChip({ label, ...props }: LinkLabelChipProps) {
  switch (label.kind) {
    case "change-request":
      return <ChangeRequestLabel {...props} label={label} />;
    case "pipeline":
      return <PipelineLabel {...props} label={label} />;
    case "slack-channel":
      return <SlackChannelLabel {...props} label={label} />;
    case "slack-person":
      return <SlackLabel {...props} label={label} name={label.text} />;
    case "commit":
    case "ticket":
      return (
        <LinkChip {...props} {...RESTING_LABELS[label.kind]} label={label} text={label.text} />
      );
  }
}

/** The label at rest, for places that cannot hold a link of their own. */
export function LinkLabelShell({ label }: { readonly label: ComposerLinkLabel }) {
  const { kind, Icon } = RESTING_LABELS[label.kind];
  return (
    <ContextChip kind={kind}>
      <Icon aria-hidden="true" />
      <ContextChipLabel>{label.text}</ContextChipLabel>
    </ContextChip>
  );
}

function LinkChip({
  label,
  copyMarkdown,
  onOpen,
  onContextMenu,
  kind,
  Icon,
  text,
  name,
  tooltip,
  hoverTarget = null,
}: Pick<LinkLabelChipProps, "label" | "copyMarkdown" | "onOpen" | "onContextMenu"> & {
  readonly kind: ContextChipKind;
  readonly Icon: PullRequestChipIcon;
  readonly text: string;
  readonly name?: string;
  readonly tooltip?: ReactNode;
  readonly hoverTarget?: ComponentProps<typeof PullRequestLinkPreview>["target"] | null;
}) {
  const open =
    onOpen &&
    ((event: MouseEvent<HTMLElement>) => {
      // A right-click also raises auxclick.
      if (event.button !== 2) onOpen(event, label.url);
    });
  const chip = (
    <ContextChip
      kind={kind}
      render={<a href={label.url} target="_blank" rel="noopener noreferrer" draggable={false} />}
      aria-label={name}
      className="no-underline"
      data-markdown-copy={copyMarkdown}
      onClick={open}
      onAuxClick={open}
      onContextMenu={onContextMenu && ((event) => onContextMenu(event, label.url))}
      onKeyDown={onContextMenu && openContextMenuFromKeyboard}
    >
      <Icon aria-hidden="true" />
      <ContextChipLabel>{text}</ContextChipLabel>
    </ContextChip>
  );
  return hoverTarget === null ? (
    <SharedTooltipTrigger render={chip} label={tooltip ?? label.url} />
  ) : (
    <PullRequestLinkPreview link={chip} originalUrl={label.url} target={hoverTarget} />
  );
}

function ChangeRequestLabel(props: LabelOfKind<"change-request">) {
  const gt = useGT();
  const m = useMessages();
  const { label } = props;
  const target = usePullRequestPreviewTarget(props.environmentId, label.url, props.projectId, true);
  // GitHub counts every read against a quota, so its label reads nothing until it is pointed at.
  const readsOnHover = sourceControlClients.findByChangeRequestUrl(label.url)?.kind === "github";
  const preview = useEnvironmentQuery(
    target === null || readsOnHover ? null : pullRequestEnvironment.previewCard(target),
  ).data;
  if (preview === null) {
    return (
      <LinkChip
        {...props}
        {...RESTING_LABELS["change-request"]}
        text={label.text}
        hoverTarget={readsOnHover ? target : null}
      />
    );
  }
  const state = preview.state === "open" && preview.isDraft ? "draft" : preview.state;
  const presentation = PULL_REQUEST_STATE_PRESENTATION[state];
  return (
    <LinkChip
      {...props}
      kind={PULL_REQUEST_CHIP_KINDS[state]}
      Icon={presentation.Icon}
      text={label.text}
      name={gt`${{ label: label.text }}, ${{ state: m(presentation.label) }}: ${{ title: preview.title }}`}
      tooltip={<PullRequestContextDetails metadata={{ ...preview, url: label.url }} />}
    />
  );
}

function PipelineLabel(props: LabelOfKind<"pipeline">) {
  const m = useMessages();
  const { environmentId, projectId, label } = props;
  const status =
    useEnvironmentQuery(
      environmentId === null || projectId === undefined
        ? null
        : pullRequestEnvironment.pipelineStatus({
            environmentId,
            input: {
              projectId,
              host: label.host,
              repository: label.repository,
              pipelineId: label.pipelineId,
            },
          }),
    ).data?.status ?? null;
  if (status === null)
    return <LinkChip {...props} {...RESTING_LABELS.pipeline} text={label.text} />;
  const { kind, Icon, text } = PIPELINE_PRESENTATION[status];
  return <LinkChip {...props} kind={kind} Icon={Icon} text={m(text)} />;
}

function SlackLabel(props: LinkLabelChipProps & { readonly name: string }) {
  return (
    <SlackContextChip
      record={{ label: props.name, permalink: props.label.url }}
      copyMarkdown={props.copyMarkdown}
    />
  );
}

function SlackChannelLabel(props: LabelOfKind<"slack-channel">) {
  const { channelId, text } = props.label;
  const name = useSlackChannelName(
    text === `#${channelId}` ? props.environmentId : null,
    channelId,
  );
  return <SlackLabel {...props} name={name === null ? text : `#${name}`} />;
}
