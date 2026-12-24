import * as Context from "effect/Context";
import * as Layer from "effect/Layer";

import * as GitLabPullRequestCli from "./GitLabPullRequestCli.ts";

/** How merge requests are read and written. */
export class GitLabTransport extends Context.Service<
  GitLabTransport,
  GitLabPullRequestCli.GitLabPullRequestCli["Service"]
>()("@t3tools/source-control-gitlab/server/GitLabTransport") {}

export const layer = Layer.effect(GitLabTransport, GitLabPullRequestCli.GitLabPullRequestCli);
