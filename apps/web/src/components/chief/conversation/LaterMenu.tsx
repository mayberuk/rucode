import type { TimestampFormat } from "@t3tools/contracts/settings";
import { laterChoices } from "@t3tools/shared/chief/cardTimes";
import { useGT } from "gt-react";
import { ChevronDownIcon } from "lucide-react";
import { useRef, useState } from "react";

import { Button } from "~/components/ui/button";
import { Calendar } from "~/components/ui/calendar";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "~/components/ui/menu";
import { Popover, PopoverPopup } from "~/components/ui/popover";
import { formatShortTimestamp, weekStartsOn } from "~/timestampFormat";

/** The hour a picked day comes back, the same as "Tomorrow". */
const MORNING_HOUR = 8;

function dayAfter(date: Date): Date {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + 1);
}

export function LaterMenu({
  onLater,
  timestampFormat,
  onFocusMessageBox,
}: {
  onLater: (until: string) => void;
  timestampFormat: TimestampFormat;
  onFocusMessageBox?: (() => void) | undefined;
}) {
  const gt = useGT();
  const trigger = useRef<HTMLButtonElement>(null);
  const chosen = useRef(false);
  const toCalendar = useRef(false);
  const [openedAt, setOpenedAt] = useState(() => new Date());
  const [picking, setPicking] = useState(false);

  const labels = {
    hour: gt`In an hour`,
    evening: gt`This evening`,
    tomorrow: gt`Tomorrow`,
  };
  const choose = (until: string) => {
    chosen.current = true;
    onLater(until);
  };
  const focusMessageBoxIfChosen = (): boolean => {
    if (!chosen.current || !onFocusMessageBox) return false;
    onFocusMessageBox();
    return true;
  };

  return (
    <>
      <Menu
        onOpenChange={(open) => {
          if (!open) return;
          chosen.current = false;
          toCalendar.current = false;
          setOpenedAt(new Date());
        }}
      >
        <MenuTrigger ref={trigger} render={<Button size="sm" variant="ghost-muted" />}>
          {gt({ context: "put a question off" })`Later`}
          <ChevronDownIcon />
        </MenuTrigger>
        <MenuPopup
          align="end"
          finalFocus={() => !toCalendar.current && !focusMessageBoxIfChosen()}
        >
          {laterChoices(openedAt, new Intl.DateTimeFormat().resolvedOptions().timeZone).map(
            (choice) => (
              <MenuItem
                key={choice.id}
                className="pointer-coarse:min-h-11"
                onClick={() => choose(choice.at)}
              >
                {labels[choice.id]}
                <span className="ms-auto ps-6 text-muted-foreground text-xs tabular-nums">
                  {formatShortTimestamp(choice.at, timestampFormat)}
                </span>
              </MenuItem>
            ),
          )}
          <MenuItem
            className="pointer-coarse:min-h-11"
            onClick={() => {
              toCalendar.current = true;
              setPicking(true);
            }}
          >
            {gt`Pick a date`}
          </MenuItem>
        </MenuPopup>
      </Menu>
      <Popover open={picking} onOpenChange={setPicking}>
        <PopoverPopup
          anchor={trigger}
          align="end"
          aria-label={gt`Pick a date`}
          finalFocus={() => (focusMessageBoxIfChosen() ? false : trigger.current)}
        >
          <Calendar
            className="pointer-coarse:[--cell-size:--spacing(11)]"
            autoFocus
            mode="single"
            required
            selected={undefined}
            {...(weekStartsOn === undefined ? {} : { weekStartsOn })}
            disabled={{ before: dayAfter(openedAt) }}
            onSelect={(day: Date) => {
              setPicking(false);
              const at = new Date(day);
              at.setHours(MORNING_HOUR, 0, 0, 0);
              choose(at.toISOString());
            }}
          />
        </PopoverPopup>
      </Popover>
    </>
  );
}
