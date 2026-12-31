import { type ChatFileAttachment, type ChatImageAttachment } from "../../types";
import { ChiefReceiveQuestionParameters } from "@t3tools/contracts/chief";
import type {
  ComposerContextRecord,
  KnownComposerContextRecord,
} from "@t3tools/contracts/composerContext";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { mSource, msg } from "gt-react";
import type { MessageResolver } from "~/i18n/messages";
import { asKnownContextRecord } from "~/lib/composerContextRecords";

export function userMessageFileLabel(
  file: Pick<ChatFileAttachment, "name" | "source">,
  resolve: MessageResolver = mSource,
) {
  return file.source?._tag === "pasted-text" ? resolve(msg("Pasted text")) : file.name;
}

const decodeForwardedQuestion = Schema.decodeUnknownOption(
  Schema.fromJsonString(ChiefReceiveQuestionParameters),
);
const HIDDEN_CHIEF_IDS = /\n\n(?:\[chief-[a-z0-9-]+\]: <.*>(?:\n|$))+$/;

/** What people see of a message the server wrote for Chief, which also holds ids for it to act on. */
export function serverMessageText(text: string, resolve: MessageResolver = mSource): string {
  const question = Option.getOrNull(decodeForwardedQuestion(text));
  return question
    ? resolve(msg`A question from ${{ from: question.from }}: ${{ question: question.text }}`)
    : text.replace(HIDDEN_CHIEF_IDS, "");
}

const LONE_IMAGE_MAX_HEIGHT_PX = 192;
/** Keeps a sliver of an image tappable; past it the whole image still shows, letterboxed. */
export const LONE_IMAGE_MIN_SIDE_PX = 24;

/** A lone image's frame in a wide column: its own shape, at most 192px tall and never upscaled. */
export function loneImageFrameSize(natural: { width: number; height: number }) {
  const height = Math.min(natural.height, LONE_IMAGE_MAX_HEIGHT_PX);
  const width = Math.max(
    (height * natural.width) / natural.height,
    Math.min(LONE_IMAGE_MIN_SIDE_PX, natural.width),
  );
  return { width, height };
}

/** An annotation owns only the screenshot its record names; messages from before structured context matched by file name. */
export function resolvePreviewAnnotationImage(input: {
  record: Extract<KnownComposerContextRecord, { kind: "preview-annotation" }>;
  recordsById: ReadonlyMap<string, ComposerContextRecord>;
  userImages: ReadonlyArray<ChatImageAttachment>;
  legacy: boolean;
}): ChatImageAttachment | null {
  if (input.record.screenshotContextId) {
    const screenshotRecord = asKnownContextRecord(
      input.recordsById.get(input.record.screenshotContextId),
    );
    return screenshotRecord?.kind === "image"
      ? (input.userImages.find((image) => image.id === screenshotRecord.attachmentId) ?? null)
      : null;
  }
  if (!input.legacy) return null;
  return (
    input.userImages.find(
      (image) => image.name === `preview-annotation-${input.record.annotationId}.png`,
    ) ?? null
  );
}
