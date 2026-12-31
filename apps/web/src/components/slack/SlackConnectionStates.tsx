import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { SlackConnectionStatus } from "@t3tools/contracts/slack";
import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { CloudOffIcon, SlackIcon } from "lucide-react";
import { useState } from "react";

import { slackEnvironment } from "~/state/slack";
import { useAtomCommand } from "~/state/use-atom-command";

import { ComposerBanner } from "../chat/ComposerBanner";
import { Button } from "../ui/button";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia } from "../ui/empty";
import { slackSettingsLink } from "./page/slackPage.logic";
import { SlackNotConnectedSentence } from "./SlackNotConnectedSentence";

export function SlackNotConnectedState({
  status,
  environmentId,
}: {
  readonly status: Extract<SlackConnectionStatus, { readonly _tag: "not-connected" }>;
  readonly environmentId: EnvironmentId;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const refreshStatus = useAtomCommand(slackEnvironment.refreshStatus);
  const [refreshing, setRefreshing] = useState(false);
  const retry = async () => {
    setRefreshing(true);
    await refreshStatus({ environmentId, input: {} });
    setRefreshing(false);
  };
  return (
    <Empty size="compact">
      <EmptyHeader>
        <EmptyMedia>
          <SlackIcon aria-hidden className="size-6 text-muted-foreground" />
        </EmptyMedia>
        <EmptyDescription>
          <SlackNotConnectedSentence
            reason={status.reason}
            command={status.command}
            pointsToSettings
          />
        </EmptyDescription>
      </EmptyHeader>
      <EmptyContent>
        {status.reason === "unavailable" ? (
          <Button size="sm" variant="outline" disabled={refreshing} onClick={() => void retry()}>
            {gt`Try again`}
          </Button>
        ) : (
          <Button
            size="sm"
            variant="outline"
            onClick={() => void navigate(slackSettingsLink(environmentId))}
          >
            {gt`Connect Slack`}
          </Button>
        )}
      </EmptyContent>
    </Empty>
  );
}

export function SlackReconnectingBanner({ unreachable }: { readonly unreachable?: boolean }) {
  const gt = useGT();
  return (
    <ComposerBanner.Root variant="warning" detached density="comfortable">
      <ComposerBanner.Row role="status">
        <ComposerBanner.Icon>
          <CloudOffIcon />
        </ComposerBanner.Icon>
        <ComposerBanner.Content>
          <span className="text-muted-foreground">
            {unreachable
              ? gt`Can't reach Slack's live feed. Only @mentions update, about once an hour.`
              : gt`Live updates paused. Reconnecting…`}
          </span>
        </ComposerBanner.Content>
      </ComposerBanner.Row>
    </ComposerBanner.Root>
  );
}

export function SlackUnavailableState({ onRetry }: { readonly onRetry: () => void }) {
  const gt = useGT();
  return (
    <Empty size="compact">
      <EmptyHeader>
        <EmptyMedia>
          <SlackIcon aria-hidden className="size-6 text-muted-foreground" />
        </EmptyMedia>
        <EmptyDescription>{gt`Slack isn't available here right now.`}</EmptyDescription>
      </EmptyHeader>
      <EmptyContent>
        <Button size="sm" variant="outline" onClick={onRetry}>
          {gt`Try again`}
        </Button>
      </EmptyContent>
    </Empty>
  );
}
