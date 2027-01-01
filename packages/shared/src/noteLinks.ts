import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ComposerContextId } from "@t3tools/contracts/composerContext";
import type { Nodes } from "mdast";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import remarkParse from "remark-parse";
import { unified } from "unified";

import { replaceComposerContextReferences } from "./composerContextReferences.ts";

export const NOTE_LINK_PROTOCOL = "t3-note";
const PREFIX = `${NOTE_LINK_PROTOCOL}://v1/`;

/** Names one note on one machine. Notes belong to a machine, so no project is needed. */
export interface NoteLink {
  readonly environmentId: EnvironmentId;
  readonly key: string;
}

const decodeEnvironmentId = Schema.decodeUnknownOption(EnvironmentId);

// A bare parenthesis would end the Markdown destination early.
const segment = (id: string) =>
  encodeURIComponent(id).replaceAll("(", "%28").replaceAll(")", "%29");

const noteLinkHref = ({ environmentId, key }: NoteLink) =>
  `${PREFIX}${segment(environmentId)}/${segment(key)}`;

/** A Markdown link, so the title stays readable wherever the text is pasted. */
export function formatNoteLink(link: NoteLink, title: string): string {
  const text = title.replace(/\s+/g, " ").trim();
  // An unpaired backtick would open a code span that swallows the link.
  const unpaired = (text.match(/`/g)?.length ?? 0) % 2 === 1;
  const label = text.replace(unpaired ? /[\\[\]<`]/g : /[\\[\]<]/g, "\\$&");
  return `[${label || link.key}](${noteLinkHref(link)})`;
}

const escapeHtml = (value: string) =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");

/** Notes for the clipboard: Markdown for plain text fields, linked titles for rich ones. */
export function noteLinksClipboard(notes: ReadonlyArray<NoteLink & { readonly title: string }>): {
  readonly text: string;
  readonly html: string;
} {
  const links = notes.map((note) => formatNoteLink(note, note.title));
  const anchors = notes.map(
    (note) =>
      `<a href="${escapeHtml(noteLinkHref(note))}">${escapeHtml(note.title || note.key)}</a>`,
  );
  return notes.length === 1
    ? { text: links[0]!, html: anchors[0]! }
    : {
        text: links.map((link) => `- ${link}`).join("\n"),
        html: `<ul>${anchors.map((anchor) => `<li>${anchor}</li>`).join("")}</ul>`,
      };
}

export function parseNoteLinkHref(href: string): NoteLink | null {
  if (!href.startsWith(PREFIX)) return null;
  const parts = href.slice(PREFIX.length).split("/");
  if (parts.length !== 2) return null;
  try {
    const environmentId = Option.getOrNull(decodeEnvironmentId(decodeURIComponent(parts[0]!)));
    const key = decodeURIComponent(parts[1]!);
    return environmentId === null || key === "" ? null : { environmentId, key };
  } catch {
    return null;
  }
}

function createMarkdownParser() {
  return unified().use(remarkParse);
}
let markdownParser: ReturnType<typeof createMarkdownParser> | undefined;

/** Rewrites each note link outside code that `replace` answers for. */
export function replaceNoteLinks(
  markdown: string,
  replace: (link: NoteLink, title: string) => string | undefined,
): string {
  if (!markdown.includes(PREFIX)) return markdown;
  // Remark omits a leading byte order mark from its offsets.
  const offset = markdown.startsWith("\uFEFF") ? 1 : 0;
  let result = "";
  let cursor = 0;
  const visit = (node: Nodes) => {
    const link = node.type === "link" ? parseNoteLinkHref(node.url) : null;
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    if (link && start !== undefined && end !== undefined) {
      const source = markdown.slice(start + offset, end + offset);
      const title = source.startsWith("[")
        ? source.slice(1, source.lastIndexOf("](")).replace(/\\([\\[\]<`])/g, "$1")
        : link.key;
      const rewritten = replace(link, title);
      if (rewritten === undefined) return;
      result += markdown.slice(cursor, start + offset) + rewritten;
      cursor = end + offset;
      return;
    }
    if ("children" in node) for (const child of node.children) visit(child);
  };
  visit((markdownParser ??= createMarkdownParser()).parse(markdown));
  return cursor === 0 ? markdown : result + markdown.slice(cursor);
}

/** A note chip means nothing outside its draft or message, so copied text names the note itself. */
export function noteReferencesToLinks(
  text: string,
  noteFor: (contextId: ComposerContextId) => (NoteLink & { readonly title: string }) | undefined,
): string {
  return replaceComposerContextReferences(text, (reference) => {
    const note = reference.kind === "note" ? noteFor(reference.contextId) : undefined;
    return note ? formatNoteLink(note, note.title) : reference.source;
  });
}
