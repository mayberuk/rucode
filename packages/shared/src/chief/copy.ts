import type {
  ComposerContextRecord,
  OrchestrationMessageContext,
  ThreadContextRecord,
} from "@t3tools/contracts/composerContext";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";

import {
  collectComposerContextReferences,
  replaceComposerContextReferences,
  toKindScopedComposerContextId,
} from "../composerContextReferences.ts";

/** Its own id, so a plain link to Chief's chat in the same message stays a plain link. */
export function chiefCopyRecord({ environmentId, threadId }: ScopedThreadRef): ThreadContextRecord {
  return {
    version: 1,
    kind: "thread",
    contextId: toKindScopedComposerContextId("thread", `chief-copy/${environmentId}/${threadId}`),
    label: "Chief",
    environmentId,
    threadId,
    title: "Chief",
    sendCopy: true,
  };
}

interface TaggedMessage {
  readonly text: string;
  readonly context?: OrchestrationMessageContext | undefined;
}

export const isChiefCopyRecord = (
  record: ComposerContextRecord | undefined,
): record is ThreadContextRecord & { readonly sendCopy: true } =>
  record?.kind === "thread" && "sendCopy" in record && record.sendCopy === true;

export function chiefCopyTarget({ text, context }: TaggedMessage): ThreadContextRecord | null {
  const records = context?.records.filter(isChiefCopyRecord) ?? [];
  if (records.length === 0) return null;
  const referenced = new Set(collectComposerContextReferences(text).map((ref) => ref.contextId));
  return records.find((record) => referenced.has(record.contextId)) ?? null;
}

const LEADING_COMMAND = /^\s*(?:\/|\p{Sc}[a-zA-Z0-9:_-]*[a-zA-Z])/u;

/** The words for Chief's chat: the tag as plain text, and no command that would run there. */
export function chiefCopyContent({ text, context }: TaggedMessage) {
  const records = context?.records ?? [];
  const tags = new Set(records.filter(isChiefCopyRecord).map((record) => record.contextId));
  const plain = replaceComposerContextReferences(text, (ref) =>
    tags.has(ref.contextId) ? "@Chief" : ref.source,
  );
  return {
    text: LEADING_COMMAND.test(plain) ? `\u2060${plain}` : plain,
    records: records.filter((record) => !isChiefCopyRecord(record)),
  };
}
