import * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as GitLabCli from "./GitLabCli.ts";
import * as GitLabGatewayReads from "./GitLabGatewayReads.ts";
import * as GitLabPullRequestCli from "./GitLabPullRequestCli.ts";

/** How merge requests are read and written. */
export class GitLabTransport extends Context.Service<
  GitLabTransport,
  GitLabPullRequestCli.GitLabPullRequestCli["Service"] & {
    /** The read a write is let through on, answered for the account `glab` writes as. */
    readonly getMergeRequestForWrite: GitLabPullRequestCli.GitLabPullRequestCli["Service"]["getMergeRequestDetail"];
  }
>()("@t3tools/source-control-gitlab/server/GitLabTransport") {}

const NO_REACTIONS: Effect.Success<ReturnType<GitLabTransport["Service"]["listReactions"]>> = {
  reactions: [],
  reactionsByNoteId: new Map(),
  editedAtByNoteId: new Map(),
  botLogins: new Set(),
  approvers: new Map(),
  approvalHeadSha: null,
};

const noReactions = (reason: string) =>
  Effect.logWarning("GitLab reactions and approvals not read; glab is unusable", { reason }).pipe(
    Effect.as(NO_REACTIONS),
  );

const servesHost = (gatewayHost: string, host: string) =>
  gatewayHost === ""
    ? !/^(?:altssh\.)?gitlab\.com(?::\d+)?$/.test(GitLabCli.hostOf(host))
    : GitLabCli.hostOf(gatewayHost) === GitLabCli.hostOf(host);

const make = Effect.gen(function* () {
  const sourceControl = yield* SourceControlHost.SourceControlHost;
  const glab = yield* GitLabPullRequestCli.GitLabPullRequestCli;
  const gateway = yield* GitLabGatewayReads.GitLabGatewayReads;

  const readsThroughGateway = (host: string | undefined) =>
    host === undefined
      ? Effect.succeed(false)
      : GitLabCli.readGitLabSettings(sourceControl).pipe(
          Effect.map(
            (saved) => saved.transport === "gateway" && servesHost(saved.gatewayHost, host),
          ),
        );

  // A failed gateway read is returned as it is: answering from glab would hide a broken setting.
  const read =
    <Input extends { readonly host?: string | undefined }, A, E>(
      viaGateway: (input: Input) => Effect.Effect<A, E>,
      viaGlab: (input: Input) => Effect.Effect<A, E>,
    ) =>
    (input: Input) =>
      readsThroughGateway(input.host).pipe(
        Effect.flatMap((served) => (served ? viaGateway(input) : viaGlab(input))),
      );

  return GitLabTransport.of({
    // Writes, and the reads that only prepare one, stay with glab.
    ...glab,
    getViewerUsername: read(gateway.getViewerUsername, glab.getViewerUsername),
    listMergeRequests: read(gateway.listMergeRequests, glab.listMergeRequests),
    supportsGraphqlList: read(gateway.supportsGraphqlList, glab.supportsGraphqlList),
    getMergeRequestPreview: read(
      (input: Parameters<typeof glab.getMergeRequestPreview>[0]) =>
        gateway.getMergeRequestDetail({ ...input, downstreamChecks: false }),
      glab.getMergeRequestPreview,
    ),
    getMergeRequestDetail: read(gateway.getMergeRequestDetail, glab.getMergeRequestDetail),
    getMergeRequestForWrite: glab.getMergeRequestDetail,
    readCheckLogs: read(gateway.readCheckLogs, glab.readCheckLogs),
    getListStates: read(gateway.getListStates, glab.getListStates),
    listMergeRequestStats: read(gateway.listMergeRequestStats, glab.listMergeRequestStats),
    getMergeRequestFileStats: read(gateway.getMergeRequestFileStats, glab.getMergeRequestFileStats),
    getMergeRequestWatchFingerprint: read(
      gateway.getMergeRequestWatchFingerprint,
      glab.getMergeRequestWatchFingerprint,
    ),
    listNotes: read(gateway.listNotes, glab.listNotes),
    listCommits: read(gateway.listCommits, glab.listCommits),
    getMergeRequestDiff: read(gateway.getMergeRequestDiff, glab.getMergeRequestDiff),
    getMergeRequestDiffFileContents: read(
      gateway.getMergeRequestDiffFileContents,
      glab.getMergeRequestDiffFileContents,
    ),
    getFileRevisions: read(gateway.getFileRevisions, glab.getFileRevisions),
    listDiscussions: read(gateway.listDiscussions, glab.listDiscussions),
    // No gateway tool reads reactions, and an unusable glab must not cost the reader the
    // conversation the gateway did answer.
    listReactions: read(
      (input) =>
        glab.listReactions(input).pipe(
          Effect.catchTags({
            GitLabCliUnavailableError: (error) => noReactions(error._tag),
            GitLabCliAuthenticationError: (error) => noReactions(error._tag),
          }),
        ),
      glab.listReactions,
    ),
  });
});

export const layer = Layer.effect(GitLabTransport, make).pipe(
  Layer.provide(GitLabGatewayReads.layer),
);
