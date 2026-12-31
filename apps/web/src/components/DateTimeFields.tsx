import { useId, useState } from "react";
import { T } from "gt-react";
import { CalendarIcon } from "lucide-react";
import { useFormattingLocale } from "../i18n/I18nProvider";
import { weekStartsOn } from "../timestampFormat";
import { Button } from "./ui/button";
import { Calendar } from "./ui/calendar";
import { Input } from "./ui/input";
import { Label } from "./ui/label";
import { Popover, PopoverPopup, PopoverTrigger } from "./ui/popover";

export function DateTimeFields(props: {
  readonly date: Date;
  readonly time: string;
  /** Days before this one cannot be picked. */
  readonly today: Date;
  readonly calendarLabel: string;
  readonly onDateChange: (date: Date) => void;
  readonly onTimeChange: (time: string) => void;
}) {
  const id = useId();
  const locale = useFormattingLocale();
  const [calendarOpen, setCalendarOpen] = useState(false);
  return (
    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
      <div className="flex min-w-0 flex-col gap-2">
        <Label htmlFor={`${id}-date`}>
          <T context="calendar date">Date</T>
        </Label>
        <Popover open={calendarOpen} onOpenChange={setCalendarOpen}>
          <PopoverTrigger
            render={
              <Button id={`${id}-date`} variant="outline" className="w-full justify-between" />
            }
          >
            {props.date.toLocaleDateString(locale, {
              calendar: "gregory",
              month: "short",
              day: "numeric",
              year: "numeric",
            })}
            <CalendarIcon className="size-4 text-muted-foreground" />
          </PopoverTrigger>
          <PopoverPopup align="start" aria-label={props.calendarLabel}>
            <Calendar
              mode="single"
              required
              selected={props.date}
              defaultMonth={props.date}
              {...(weekStartsOn === undefined ? {} : { weekStartsOn })}
              disabled={{ before: props.today }}
              onSelect={(selected) => {
                props.onDateChange(selected);
                setCalendarOpen(false);
              }}
            />
          </PopoverPopup>
        </Popover>
      </div>
      <Label className="flex min-w-0 flex-col items-stretch" htmlFor={`${id}-time`}>
        <T context="time of day">Time</T>
        <Input
          nativeInput
          id={`${id}-time`}
          className="h-9 sm:h-8"
          type="time"
          required
          value={props.time}
          onChange={(event) => props.onTimeChange(event.target.value)}
        />
      </Label>
    </div>
  );
}
