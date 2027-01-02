import type { RepositoryIdentity } from "@t3tools/contracts/environment";
import type { IssueTrackerConnection, IssueTrackerConnectionList } from "@t3tools/contracts/issue";
import { markdownLinkExclusionRanges } from "@t3tools/shared/composerContextReferences";
import { excludeOverlappingRanges } from "@t3tools/shared/composerInlineTokens";
import { markdownCodeRanges } from "@t3tools/shared/markdownLinks";

import { projectChangeRequestUrl } from "../changeRequestLinks.ts";
import { changeRequestSigil, sourceControlClients } from "../sourceControlClients.ts";

/**
 * A label kept in the message as an ordinary Markdown link, so the agent and any older client or
 * server read its full address.
 */
export type ComposerLinkLabel = {
  readonly text: string;
  readonly url: string;
} & (
  | { readonly kind: "change-request" }
  | { readonly kind: "commit" }
  | { readonly kind: "ticket" }
  | { readonly kind: "slack-person" }
  | { readonly kind: "slack-channel"; readonly channelId: string }
  | {
      readonly kind: "pipeline";
      readonly host: string;
      readonly repository: string;
      readonly pipelineId: number;
    }
);

const LABEL_LINK = /\[([^[\]\\\r\n]{1,120})\]\((https?:\/\/[^\s()<>]+)\)/g;
// A link right after a quote is an argument or a string in code, which must paste unchanged.
const BARE_LINK = /(?<![^\s([{])https?:\/\/[^\s<>"'`\uFFFC]+/g;
const TRAILING_PUNCTUATION = /[.,;:!?)\]}"'”’…]+$/u;
const OPENS_WORD = /[\s([{"'“‘]/u;
const PIPELINE_PATH = /^\/(?!groups\/)([^/]+(?:\/[^/]+)+)\/-\/pipelines\/(\d+)(?:\/|$)/u;
const TICKET = /^([A-Z][A-Z0-9_]*)-[1-9]\d*$/u;
const SLACK_PATH = /^\/(archives|team)\/([A-Z][A-Z0-9]+)\/?$/u;
const SHORT_COMMIT_LENGTH = 7;

const webUrl = (value: string) => (URL.canParse(value) ? new URL(value) : null);

const lastSegment = (path: string) => path.slice(path.lastIndexOf("/") + 1);

function parsePipelineUrl(url: URL) {
  const match = PIPELINE_PATH.exec(url.pathname);
  const pipelineId = Number(match?.[2]);
  return match && Number.isSafeInteger(pipelineId) && pipelineId > 0
    ? { host: url.host.toLowerCase(), repository: match[1]!, pipelineId }
    : null;
}

function parseSlackUrl(url: URL) {
  const match = url.hostname.endsWith(".slack.com") ? SLACK_PATH.exec(url.pathname) : null;
  return match ? { resource: match[1]!, id: match[2]! } : null;
}

/** Null for a link whose own text does not have a label's shape: that one stays a link. */
export function parseComposerLinkLabel(text: string, href: string): ComposerLinkLabel | null {
  const url = webUrl(href);
  if (url === null) return null;
  const base = { text, url: href };
  const changeRequest = sourceControlClients.parseChangeRequestUrl(href);
  if (changeRequest !== null) {
    const number = `${changeRequestSigil(changeRequest.definition.kind)}${changeRequest.link.number}`;
    return text === number || text === `${lastSegment(changeRequest.link.repository)}${number}`
      ? { ...base, kind: "change-request" }
      : null;
  }
  const commit = sourceControlClients.parseCommitUrl(href)?.link;
  if (commit !== undefined)
    return text === commit.sha.slice(0, SHORT_COMMIT_LENGTH) ? { ...base, kind: "commit" } : null;
  const pipeline = parsePipelineUrl(url);
  if (pipeline !== null)
    return text === `Pipeline ${pipeline.pipelineId}`
      ? { ...base, kind: "pipeline", ...pipeline }
      : null;
  const slack = parseSlackUrl(url);
  if (slack !== null) {
    if (slack.resource === "team") return { ...base, kind: "slack-person" };
    return text.startsWith("#") ? { ...base, kind: "slack-channel", channelId: slack.id } : null;
  }
  if (TICKET.test(text) && url.pathname.split("/").includes(text))
    return { ...base, kind: "ticket" };
  return null;
}

export function collectComposerLinkLabels(text: string) {
  if (!text.includes("](http")) return [];
  const found = Array.from(text.matchAll(LABEL_LINK)).flatMap((match) => {
    const label =
      text[match.index - 1] === "!" ? null : parseComposerLinkLabel(match[1]!, match[2]!);
    return label === null
      ? []
      : [{ label, source: match[0], start: match.index, end: match.index + match[0].length }];
  });
  return found.length === 0 ? found : excludeOverlappingRanges(found, markdownCodeRanges(text));
}

export function composerLinkLabelsToPlainText(text: string): string {
  return collectComposerLinkLabels(text).reduceRight(
    (plain, { label, start, end }) => plain.slice(0, start) + label.text + plain.slice(end),
    text,
  );
}

export function formatComposerLinkLabel(text: string, url: string): string {
  const label = text
    .replace(/[[\]\\\r\n]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return `[${label.slice(0, 120)}](${url.replaceAll("(", "%28").replaceAll(")", "%29")})`;
}

/** `identity` is the chat's own repository, which a change request label leaves unnamed. */
function linkLabelSource(
  href: string,
  identity: RepositoryIdentity | null | undefined,
): string | null {
  const url = webUrl(href);
  if (url === null) return null;
  const changeRequest = sourceControlClients.parseChangeRequestUrl(href);
  if (changeRequest !== null) {
    const { definition, link } = changeRequest;
    const sigil = changeRequestSigil(definition.kind);
    const project = identity?.provider ? sourceControlClients.get(identity.provider) : null;
    if (sigil !== "!") {
      // Any site can have a `/pull/12` page, so the host itself must be known as GitHub.
      const known =
        project?.kind === "github" && project.canReadChangeRequestOnHost(identity!, link);
      if (definition.kind !== "github" || !definition.repositoryUrlFromPage?.(url, known))
        return null;
    }
    const own = project?.isChangeRequestInRepository(identity!, link) ?? false;
    return formatComposerLinkLabel(
      `${own ? "" : lastSegment(link.repository)}${sigil}${link.number}`,
      href,
    );
  }
  const commit = sourceControlClients.parseCommitUrl(href)?.link;
  if (commit !== undefined)
    return formatComposerLinkLabel(commit.sha.slice(0, SHORT_COMMIT_LENGTH), href);
  const pipeline = parsePipelineUrl(url);
  if (pipeline !== null) return formatComposerLinkLabel(`Pipeline ${pipeline.pipelineId}`, href);
  const slack = parseSlackUrl(url);
  return slack?.resource === "archives" ? formatComposerLinkLabel(`#${slack.id}`, href) : null;
}

/** Closing parentheses stay when the address opened them, as in `?path=cart(old)`. */
function withoutTrailingPunctuation(address: string): string {
  let url = address;
  while (
    TRAILING_PUNCTUATION.test(url) &&
    !(url.endsWith(")") && url.split("(").length >= url.split(")").length)
  ) {
    url = url.slice(0, -1);
  }
  return url;
}

/** Only links become labels in pasted prose; `text` is the paste alone, never the whole draft. */
export function labelPastedLinks(
  text: string,
  identity: RepositoryIdentity | null | undefined,
): string {
  if (!text.includes("://")) return text;
  const links = Array.from(text.matchAll(BARE_LINK)).flatMap((match) => {
    if (text.slice(0, match.index).endsWith("](")) return [];
    const url = withoutTrailingPunctuation(match[0]);
    const source = linkLabelSource(url, identity);
    return source === null ? [] : [{ source, start: match.index, end: match.index + url.length }];
  });
  if (links.length === 0) return text;
  let result = "";
  let end = 0;
  for (const link of excludeOverlappingRanges(links, markdownLinkExclusionRanges(text))) {
    result += text.slice(end, link.start) + link.source;
    end = link.end;
  }
  return result + text.slice(end);
}

export interface FinishedText {
  /** The line up to the end of the finished word, without the character that finished it. */
  readonly before: string;
  /** `.` and `:` can still go on, as in `host.local` and `host:3000`; a space cannot. */
  readonly mayContinue: boolean;
}

/** Null while the word before the caret is still being typed. */
export function finishedText(lineBeforeCaret: string): FinishedText | null {
  const last = lineBeforeCaret.at(-1);
  if (last === undefined) return null;
  const spaced = /\s/u.test(last);
  if (!spaced && !TRAILING_PUNCTUATION.test(last)) return null;
  const typed = lineBeforeCaret.slice(0, -1);
  const before = spaced ? typed.replace(TRAILING_PUNCTUATION, "") : typed;
  // An open backtick is code that has not been closed yet.
  if (before === "" || /\s$/u.test(before) || before.split("`").length % 2 === 0) return null;
  return { before, mayContinue: last === "." || last === ":" };
}

export function lastWord(before: string): string {
  let start = before.length;
  while (start > 0 && !OPENS_WORD.test(before[start - 1]!)) start -= 1;
  return before.slice(start);
}

/** The longest of `names` that `before` ends with as whole words, spelled exactly. */
export function endingName<Named extends { readonly label: string }>(
  before: string,
  names: ReadonlyArray<Named>,
): Named | null {
  let found: Named | null = null;
  for (const named of names) {
    const start = before.length - named.label.length;
    if (
      named.label.length > (found?.label.length ?? 0) &&
      before.endsWith(named.label) &&
      (start === 0 || OPENS_WORD.test(before[start - 1]!))
    )
      found = named;
  }
  return found;
}

export function typedChangeRequestSource(
  word: string,
  identity: RepositoryIdentity | null | undefined,
): string | null {
  const number = Number(/^!([1-9]\d{0,8})$/u.exec(word)?.[1]);
  if (!number || identity?.provider === undefined || changeRequestSigil(identity.provider) !== "!")
    return null;
  const repository = sourceControlClients.repositorySelector(identity);
  const url = repository === null ? null : projectChangeRequestUrl(identity, repository, number);
  return url === null ? null : formatComposerLinkLabel(word, url);
}

export const isTicketShaped = (word: string) => TICKET.test(word);

function ticketUrl(connection: IssueTrackerConnection, key: string): string | null {
  if (connection.workspace === undefined) return null;
  // Jira serves each workspace from its own site, which is what it reports as the workspace.
  return connection.workspace.endsWith(`.${connection.host}`)
    ? `https://${connection.workspace}/browse/${key}`
    : `https://${connection.host}/${connection.workspace}/issue/${key}`;
}

/**
 * A ticket is one only when a tracker this login is connected to has its project, unlike `UTF-8`.
 * Two sites with the same project leave it text, since either could be meant.
 */
export function typedTicketSource(
  word: string,
  connections: IssueTrackerConnectionList | null,
): string | null {
  const scope = TICKET.exec(word)?.[1];
  if (scope === undefined || connections === null) return null;
  const urls = new Set<string>();
  for (const connection of [...connections.trackers, ...(connections.accounts ?? [])]) {
    if (connection.account === null || !connection.scopes.some(({ key }) => key === scope))
      continue;
    const url = ticketUrl(connection, word);
    if (url !== null) urls.add(url);
  }
  const [url] = urls;
  return url !== undefined && urls.size === 1 ? formatComposerLinkLabel(word, url) : null;
}
