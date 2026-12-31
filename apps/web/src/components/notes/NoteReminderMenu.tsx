import type { Note, NoteComesBackInput } from "@t3tools/contracts/note";
import { useGT } from "gt-react";
import { CheckIcon, ChevronDownIcon } from "lucide-react";
import { useRef, useState } from "react";

import { Button } from "~/components/ui/button";
import { Calendar } from "~/components/ui/calendar";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "~/components/ui/menu";
import { Popover, PopoverPopup } from "~/components/ui/popover";
import { useFormattingLocale } from "~/i18n/I18nProvider";
import { weekStartsOn } from "~/timestampFormat";

import { daysAfter, nextMonday, parseNoteDay, toNoteDay } from "./noteTicket.logic";

export type NoteReminder = Pick<NoteComesBackInput, "comesBack" | "someday">;

const AFTER_LIMIT = 3;

export function NoteReminderMenu(props: {
  comesBack: Note["comesBack"];
  someday: boolean;
  afterChoices: ReadonlyArray<{ readonly key: string; readonly title: string }>;
  busy: boolean;
  onChange: (value: NoteReminder) => void;
}) {
  const gt = useGT();
  const locale = useFormattingLocale();
  const trigger = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [pickingDate, setPickingDate] = useState(false);
  const [today, setToday] = useState(() => new Date());
  const { comesBack, someday, onChange } = props;

  const shown = (() => {
    if (someday || comesBack === null) return null;
    if (comesBack.type === "note") return gt`After ${{ title: comesBack.title }}`;
    if (comesBack.type === "event") return gt`After ${{ title: comesBack.text }}`;
    return parseNoteDay(comesBack.day).toLocaleDateString(locale, {
      calendar: "gregory",
      weekday: "short",
      month: "short",
      day: "numeric",
    });
  })();
  const onDay = (day: string) => onChange({ comesBack: { type: "date", day }, someday: false });
  const check = <CheckIcon aria-hidden className="ms-auto" />;
  const monday = nextMonday(today);
  const selected = comesBack?.type === "date" ? parseNoteDay(comesBack.day) : undefined;

  return (
    <span className="inline-flex min-w-0 items-center gap-2 text-muted-foreground">
      {shown === null ? null : <span>{gt`Comes back`}</span>}
      {/* aria-disabled, not disabled: focus has to stay on the button the menu returns it to. */}
      <Menu
        open={open}
        onOpenChange={(next) => {
          // The ticket can stay mounted past midnight.
          if (next) setToday(new Date());
          setOpen(next && !props.busy);
        }}
      >
        <MenuTrigger
          ref={trigger}
          aria-disabled={props.busy || undefined}
          aria-label={shown === null ? undefined : gt`Comes back: ${{ value: shown }}`}
          render={<Button variant="secondary" size="sm-multiline" />}
        >
          {shown ?? gt`Remind me`}
          <ChevronDownIcon />
        </MenuTrigger>
        <MenuPopup align="start" finalFocus={!pickingDate}>
          <MenuItem onClick={() => onDay(monday)}>
            {gt`Monday`}
            {selected && toNoteDay(selected) === monday ? check : null}
          </MenuItem>
          <MenuItem onClick={() => setPickingDate(true)}>{gt`Pick a date`}</MenuItem>
          {props.afterChoices.slice(0, AFTER_LIMIT).map(({ key, title }) => (
            <MenuItem
              key={key}
              onClick={() => onChange({ comesBack: { type: "note", key, title }, someday: false })}
            >
              {gt`After ${{ title }}`}
              {comesBack?.type === "note" && comesBack.key === key ? check : null}
            </MenuItem>
          ))}
          <MenuItem onClick={() => onChange({ comesBack: null, someday: true })}>
            {gt({ context: "note status" })`Someday`}
            {someday ? check : null}
          </MenuItem>
          {someday || comesBack !== null ? (
            <MenuItem onClick={() => onChange({ comesBack: null, someday: false })}>
              {someday ? gt`Back to Open` : gt`No reminder`}
            </MenuItem>
          ) : null}
        </MenuPopup>
      </Menu>
      <Popover open={pickingDate} onOpenChange={setPickingDate}>
        <PopoverPopup
          anchor={trigger}
          align="start"
          finalFocus={trigger}
          aria-label={gt`Pick a date`}
        >
          <Calendar
            autoFocus
            mode="single"
            required
            selected={selected}
            {...(selected === undefined ? {} : { defaultMonth: selected })}
            {...(weekStartsOn === undefined ? {} : { weekStartsOn })}
            disabled={{ before: daysAfter(today, 1) }}
            onSelect={(date) => {
              setPickingDate(false);
              onDay(toNoteDay(date));
            }}
          />
        </PopoverPopup>
      </Popover>
    </span>
  );
}
