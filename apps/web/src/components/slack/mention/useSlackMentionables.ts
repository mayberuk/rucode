import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { SlackListTab } from "@t3tools/contracts/slack";

import { useEnvironmentQuery } from "~/state/query";
import { useServerConfigs } from "~/state/entities";
import { slackEnvironment } from "~/state/slack";

import { slackMentionables } from "./slackMention.logic";

/** Slack as the login that runs this chat sees it; null reads nothing. */
function useSlackList(environmentId: EnvironmentId | null, tab: SlackListTab) {
  const hasSlack =
    useServerConfigs().get(environmentId ?? ("" as EnvironmentId))?.environment.capabilities
      .slackGateway === true;
  return useEnvironmentQuery(
    environmentId !== null && hasSlack
      ? slackEnvironment.conversations({ environmentId, input: { tab } })
      : null,
  ).data;
}

/** The people and channels of the lists the Slack page reads, which hold for five minutes. */
export function useSlackMentionables(environmentId: EnvironmentId | null) {
  const dms = useSlackList(environmentId, "dms");
  const threads = useSlackList(environmentId, "threads");
  const channels = useSlackList(environmentId, "channels");
  return slackMentionables([dms, threads, channels].flatMap((list) => list?.rows ?? []));
}

export function useSlackChannelName(
  environmentId: EnvironmentId | null,
  channelId: string,
): string | null {
  const rows = useSlackList(environmentId, "channels")?.rows ?? [];
  return rows.find(({ conversation }) => conversation.id === channelId)?.conversation.name ?? null;
}
