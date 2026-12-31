import { useState } from "react";
import { T, useGT, useMessages } from "gt-react";
import { AlarmClockIcon, CalendarClockIcon, ListEndIcon } from "lucide-react";
import {
  localSnoozeDate,
  localSnoozeTime,
  resolveCustomSnooze,
} from "@t3tools/client-runtime/state/thread-settled";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import { useNowMinute } from "../../../hooks/useNowMinute";
import { formatUpcomingTimestamp } from "../../../timestampFormat";
import { DateTimeFields } from "../../DateTimeFields";
import { Button } from "../../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../../ui/dialog";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuShortcut, MenuTrigger } from "../../ui/menu";
import { SharedTooltipTrigger } from "../../ui/shared-tooltip";
import { delayLabel, SEND_LATER_DELAY_MINUTES } from "./sendLater.logic";

export function SendLaterButton(props: {
  readonly disabled: boolean;
  /** Set while the chat works. */
  readonly onSendWhenFinished?: (() => void) | undefined;
  readonly onSchedule: (sendAt: string) => void;
  readonly timestampFormat: TimestampFormat;
  readonly onPointerDown?: ((event: { preventDefault: () => void }) => void) | undefined;
}) {
  const gt = useGT();
  const [picking, setPicking] = useState(false);
  const [open, setOpen] = useState(false);
  return (
    <>
      <Menu open={open} onOpenChange={setOpen}>
        <SharedTooltipTrigger
          render={
            <MenuTrigger
              render={
                <Button
                  size="icon-sm"
                  variant="ghost"
                  aria-label={gt`Send later`}
                  disabled={props.disabled}
                  onPointerDown={props.onPointerDown}
                  // The menu opens on mousedown, which a cancelled pointerdown never sends.
                  onClick={props.onPointerDown ? () => setOpen(true) : undefined}
                />
              }
            />
          }
          label={gt`Send later`}
        >
          <AlarmClockIcon />
        </SharedTooltipTrigger>
        <MenuPopup align="end" side="top">
          <SendLaterMenuItems {...props} onPickTime={() => setPicking(true)} />
        </MenuPopup>
      </Menu>
      {picking ? (
        <PickTimeDialog
          onClose={() => setPicking(false)}
          onPick={(sendAt) => {
            setPicking(false);
            props.onSchedule(sendAt);
          }}
        />
      ) : null}
    </>
  );
}

function SendLaterMenuItems(props: {
  readonly onSendWhenFinished?: (() => void) | undefined;
  readonly onSchedule: (sendAt: string) => void;
  readonly onPickTime: () => void;
  readonly timestampFormat: TimestampFormat;
}) {
  const resolve = useMessages();
  const nowMs = Date.parse(`${useNowMinute()}Z`);
  return (
    <>
      {props.onSendWhenFinished ? (
        <>
          <MenuItem onClick={props.onSendWhenFinished}>
            <ListEndIcon />
            <T>When it's finished</T>
          </MenuItem>
          <MenuSeparator />
        </>
      ) : null}
      {SEND_LATER_DELAY_MINUTES.map((minutes, index) => (
        <MenuItem
          key={minutes}
          inset={index > 0 ? true : undefined}
          // Counted from the click: the menu may have been open for a while.
          onClick={() => props.onSchedule(new Date(Date.now() + minutes * 60_000).toISOString())}
        >
          {index === 0 ? <AlarmClockIcon /> : null}
          {delayLabel(minutes, resolve)}
          <MenuShortcut>
            {formatUpcomingTimestamp(
              new Date(nowMs + minutes * 60_000).toISOString(),
              props.timestampFormat,
              nowMs,
              undefined,
              resolve,
            )}
          </MenuShortcut>
        </MenuItem>
      ))}
      <MenuSeparator />
      <MenuItem onClick={props.onPickTime}>
        <CalendarClockIcon />
        <T>Pick a time</T>
      </MenuItem>
    </>
  );
}

function PickTimeDialog(props: {
  readonly onClose: () => void;
  readonly onPick: (sendAt: string) => void;
}) {
  const gt = useGT();
  const [initial] = useState(() => new Date(Date.now() + 3_600_000));
  const nowMinute = useNowMinute();
  const today = new Date(Date.parse(`${nowMinute}Z`));
  today.setHours(0, 0, 0, 0);
  const [date, setDate] = useState(initial);
  const [time, setTime] = useState(() => localSnoozeTime(initial));
  const [error, setError] = useState<string | null>(null);
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) props.onClose();
      }}
    >
      <DialogPopup className="sm:max-w-md">
        <form
          className="flex min-h-0 flex-col"
          // The dialog is portaled, but its events still bubble into the composer's form.
          onSubmit={(event) => {
            event.preventDefault();
            event.stopPropagation();
            const sendAt = resolveCustomSnooze(
              { mode: "date", date: localSnoozeDate(date), time },
              new Date(),
            );
            if (sendAt === null) {
              setError(gt`Choose a valid date and time in the future.`);
              return;
            }
            props.onPick(sendAt);
          }}
        >
          <DialogHeader>
            <DialogTitle>
              <T>Send later</T>
            </DialogTitle>
            <DialogDescription>
              <T>Choose when this message is sent.</T>
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <DateTimeFields
              date={date}
              time={time}
              today={today}
              calendarLabel={gt`Choose send date`}
              onDateChange={(next) => {
                setDate(next);
                setError(null);
              }}
              onTimeChange={(next) => {
                setTime(next);
                setError(null);
              }}
            />
            {error && (
              <p role="alert" className="text-destructive">
                {error}
              </p>
            )}
          </DialogPanel>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={props.onClose}>
              <T>Cancel</T>
            </Button>
            <Button type="submit">
              <T context="verb">Schedule</T>
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}
