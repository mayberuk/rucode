import { TrimmedString } from "@t3tools/contracts/baseSchemas";
import { makeProviderSettingsSchema } from "@t3tools/contracts/settings";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import {
  buildCommitUrl,
  changeRequestUrlBelow,
  defineSourceControl,
  isChangeRequestInProjectRepository,
  isChangeRequestOnProjectHost,
  parseChangeRequestPath,
  parseIssuePath,
  parseCommitPath,
  repositoryUrlFromPagePath,
  projectChangeRequestHost,
  remoteWebOrigin,
} from "@t3tools/source-control-core/shared/definition";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import { gitLabMediaUrl, isGitLabProjectRelativePath } from "./gitLabMedia.ts";
import { icon } from "./icon.ts";
import { gitLabReferenceAutolinks } from "./referenceAutolinks.ts";

const CHECKOUT_COMMAND = /^glab\s+mr\s+checkout\s+(.+)$/i;
const CHANGE_REQUEST_REFERENCE =
  /^https?:\/\/[^/?#\s]+\/(?!groups\/)[^/?#\s]+(?:\/[^/?#\s]+)+\/-\/merge_requests\/(\d+)(?:[/?#].*)?$/i;

// Self-managed GitLab runs on any hostname and nests projects in groups.
const CHANGE_REQUEST_PATH = /^\/(?!groups\/)([^/]+(?:\/[^/]+)+)\/-\/merge_requests\/(\d+)(?:\/|$)/u;
const COMMIT_PATH = /^\/(?!groups\/)([^/]+(?:\/[^/]+)+)\/-\/commit\/([0-9a-f]+)\/?$/iu;
// An incident is an issue that GitLab also serves at `/-/issues/incident/<iid>`. No project is
// below `/groups/`: a work item there is the group's own, such as an epic.
const ISSUE_PATH =
  /^\/(?!groups\/)([^/]+(?:\/[^/]+)+)\/-\/(?:issues(?:\/incident)?|work_items)\/(\d+)(?:\/|$)/u;
// Every GitLab page inside a project sits below its first `/-/`.
const REPOSITORY_PAGE_PATH = /^\/(?!groups\/)([^/]+(?:\/[^/]+)+?)\/-\//u;
// The repository's own page, which a README heading's link opens with a fragment.
const REPOSITORY_HOME_PATH = /^\/(?!groups\/)((?:(?!-\/)[^/]+\/)+[^/]+)\/?$/u;

// `+` after the number shows the title, and `+s` the title with assignees and milestone.
const REFERENCE_FORMAT =
  /^((?:https?:)?\/\/[^?#]+\/-\/(?:issues(?:\/incident)?|work_items|epics|merge_requests)\/\d+)\+s?(?=$|[/?#])/u;

const KIND = SourceControlProviderKind.make("gitlab");

// GitLab.com also serves SSH on port 443 from this host but names every project on `gitlab.com`.
const ALT_SSH_HOST_KEY = /^altssh\.gitlab\.com\/(.+)$/u;

function canonicalRepositoryKey(key: string): string | null {
  const repository = ALT_SSH_HOST_KEY.exec(key)?.[1];
  return repository === undefined ? null : `gitlab.com/${repository}`;
}

function repositoryKeyFromRemote(key: string): string | null {
  return canonicalRepositoryKey(key)?.replace(/\.git$/u, "") ?? null;
}

// Saved identities reach the predicates as written, so a key from before this mapping still matches.
function withCanonicalKey<Identity extends { readonly canonicalKey: string }>(
  identity: Identity,
): Identity {
  const canonicalKey = canonicalRepositoryKey(identity.canonicalKey);
  return canonicalKey === null ? identity : { ...identity, canonicalKey };
}

function webHost(host: string): string {
  return host === "altssh.gitlab.com" ? "gitlab.com" : host;
}

const TRANSPORTS = ["glab", "command", "gateway"] as const;

// Settings saves `""` for a removed field and for a select's first option.
const emptyMeans = <Value extends string>(fallback: Value) =>
  SchemaTransformation.transform({
    decode: (saved: Value | "") => saved || fallback,
    encode: (value: Value): Value | "" => value,
  });

const text = (fallback: string, annotations: Schema.Annotations.Key<string>) =>
  TrimmedString.pipe(
    Schema.decodeTo(Schema.String, emptyMeans(fallback)),
    Schema.withDecodingDefault(Effect.succeed("")),
    Schema.annotateKey(annotations),
  );

export const settings = makeProviderSettingsSchema(
  {
    transport: Schema.Literals(["", ...TRANSPORTS]).pipe(
      Schema.decodeTo(Schema.Literals(TRANSPORTS), emptyMeans<(typeof TRANSPORTS)[number]>("glab")),
      Schema.withDecodingDefault(Effect.succeed("glab" as const)),
      Schema.annotateKey({
        title: "Connect through",
        description:
          "The program that reads and writes GitLab. A gateway only reads; writes still use glab.",
        providerSettingsForm: {
          control: "select",
          options: [
            { value: "glab", label: "glab" },
            { value: "command", label: "Another program" },
            { value: "gateway", label: "Gateway for reads" },
          ],
        },
      }),
    ),
    command: text("", {
      title: "Program path",
      description: "Run instead of glab, with the same arguments.",
      providerSettingsForm: {
        placeholder: "/usr/local/bin/glab",
        visibleWhen: { field: "transport", values: ["command", "gateway"] },
      },
    }),
    gatewayCommand: text("mcp-gateway", {
      title: "Gateway program",
      providerSettingsForm: {
        placeholder: "mcp-gateway",
        visibleWhen: { field: "transport", values: ["gateway"] },
      },
    }),
    gatewayHost: text("", {
      title: "Gateway GitLab host",
      description: "The one host the gateway serves. Empty means any host except gitlab.com.",
      providerSettingsForm: {
        placeholder: "gitlab.example.com",
        visibleWhen: { field: "transport", values: ["gateway"] },
      },
    }),
  },
  { order: ["transport", "command", "gatewayCommand", "gatewayHost"] },
);

export type GitLabSettings = typeof settings.Type;

export const definition = defineSourceControl({
  kind: KIND,
  label: "GitLab",
  pickerLabel: "GitLab",
  icon,
  changeRequest: {
    shortLabel: "MR",
    shortLabelWithArticle: "an MR",
    singular: "merge request",
    plural: "merge requests",
  },
  repositoryPathHint: "group/project",
  publicHost: "gitlab.com",
  publishDescription: "gitlab.com",
  publishHost: () => null,
  newRepositoryOwner: (account) => ({ owner: account }),
  defaultCloneTransport: "ssh",
  changeRequestUrl: ({ host, repository, number, remoteUrl, webUrl }) =>
    webUrl
      ? changeRequestUrlBelow(webUrl, `-/merge_requests/${number}`)
      : `${remoteWebOrigin(webHost(host), remoteUrl)}/${repository}/-/merge_requests/${number}`,
  parseChangeRequestUrl: (url) => parseChangeRequestPath(url, CHANGE_REQUEST_PATH),
  parseIssueUrl: (url) => parseIssuePath(url, ISSUE_PATH),
  commitUrl: (input) => buildCommitUrl({ ...input, host: webHost(input.host) }, "-/commit"),
  parseCommitUrl: (url) => parseCommitPath(url, COMMIT_PATH),
  repositoryUrlFromPage: (url, known) =>
    repositoryUrlFromPagePath(url, REPOSITORY_PAGE_PATH) ??
    (known ? repositoryUrlFromPagePath(url, REPOSITORY_HOME_PATH) : null),
  // `!12` already links the merge request itself; `#12` is always an issue.
  changeRequestUrlFromReferenceAutolink: (url) =>
    CHANGE_REQUEST_PATH.test(url.pathname) ? url.toString() : null,
  changeRequestActions: new Set([
    "merge",
    "ready",
    "draft",
    "close",
    "reopen",
    "update-branch",
    "enable-auto-merge",
    "disable-auto-merge",
    "revert",
    "delete-branch",
  ] as const),
  checkoutCommand: ({ number }) => `glab mr checkout ${number}`,
  // `accept` is glab's alias for `merge`.
  changeRequestCloseCommand: /\bglab\s+mr\s+(?:merge|accept|close)\b/u,
  // `new` is glab's alias for `create`.
  changeRequestCreateCommand: /\bglab\s+mr\s+(?:create|new)\b/u,
  // Bot users, unlike GitHub's, have real profile pages.
  authorProfileUrl: ({ login }, repositoryUrl) =>
    new URL(`/${encodeURIComponent(login)}`, repositoryUrl).toString(),
  changeRequestSigil: "!",
  referenceAutolinks: gitLabReferenceAutolinks,
  githubEmoji: true,
  referenceFormat: REFERENCE_FORMAT,
  reviewSummaryRequired: () => false,
  // Activity can lack the viewer’s approval note, so the header cannot infer whether to offer approval.
  omitsReviewVerdicts: true,
  checkoutCommandArgument: (input) => CHECKOUT_COMMAND.exec(input)?.[1]?.trim() ?? null,
  isChangeRequestReference: (url) => CHANGE_REQUEST_REFERENCE.test(url),
  checkoutChangeRequestHost: () => null,
  changeRequestHeadRef: (number) => `refs/merge-requests/${number}/head`,
  recognizeRemote: ({ host, hostname }) =>
    hostname === "altssh.gitlab.com"
      ? { kind: KIND, name: "GitLab", baseUrl: "https://gitlab.com" }
      : hostname === "gitlab.com" || hostname.split(".").includes("gitlab")
        ? {
            kind: KIND,
            name: hostname === "gitlab.com" ? "GitLab" : "GitLab Self-Hosted",
            baseUrl: `https://${host}`,
          }
        : null,
  repositoryKeyFromRemote,
  canonicalRepositoryKey,
  isChangeRequestInRepository: (saved, link) => {
    const identity = withCanonicalKey(saved);
    return isChangeRequestInProjectRepository(
      projectChangeRequestHost(identity, KIND),
      identity,
      link,
    );
  },
  canReadChangeRequestOnHost: (saved, link) => {
    const identity = withCanonicalKey(saved);
    return isChangeRequestOnProjectHost(projectChangeRequestHost(identity, KIND), identity, link);
  },
  isRepositoryRelativePath: isGitLabProjectRelativePath,
  mediaUrl: gitLabMediaUrl,
  settings,
});
