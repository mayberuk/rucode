import type { SendLaterMessage } from "@t3tools/contracts/sendLater";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import { msg } from "gt-react";
import { minutesLeft } from "~/hooks/useNowUntil";
import type { MessageResolver } from "~/i18n/messages";
import { formatDateTimeTimestamp, formatShortTimestamp } from "../../../timestampFormat";

export const SEND_LATER_DELAY_MINUTES = [1, 5, 30, 60] as const;

export function delayLabel(minutes: number, resolve: MessageResolver): string {
  if (minutes === 1) return resolve(msg("1 minute"));
  if (minutes === 60) return resolve(msg("1 hour"));
  return resolve(msg`${{ minutes }} minutes`);
}

/** How long until a waiting message goes out, rounded up so it never reads as already due. */
export function timeLeftLabel(sendAt: string, nowMs: number, resolve: MessageResolver): string {
  const minutes = Math.max(1, minutesLeft(Date.parse(sendAt), nowMs));
  if (minutes < 60) return resolve(msg`in ${{ minutes }} min`);
  const hours = Math.round(minutes / 60);
  if (hours < 24) return resolve(msg`in ${{ hours }} h`);
  return resolve(msg`in ${{ days: Math.round(hours / 24) }} d`);
}

export function heldLabel(
  message: Pick<SendLaterMessage, "sendAt" | "held">,
  timestampFormat: TimestampFormat,
  nowMs: number,
  resolve: MessageResolver,
): string | null {
  switch (message.held?.reason) {
    case undefined:
      return null;
    case "stopped":
      return resolve(msg("Held: you stopped this chat"));
    case "late": {
      const sentToday = new Date(message.sendAt).toDateString() === new Date(nowMs).toDateString();
      const time = sentToday
        ? formatShortTimestamp(message.sendAt, timestampFormat)
        : formatDateTimeTimestamp(message.sendAt, timestampFormat);
      return resolve(msg`Held: the computer was off at ${{ time }}`);
    }
    case "archived":
      return resolve(msg("Held: this chat was archived"));
    case "failed":
      return resolve(msg`Not sent: ${{ detail: message.held.detail ?? "" }}`);
    case "off":
      return resolve(msg("Held: Send later is off"));
  }
}
