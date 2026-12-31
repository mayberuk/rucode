import {
  ACCOUNT_ICON_NAMES,
  type AccountColor,
  type AccountIconName,
} from "@t3tools/contracts/accounts";
import { ACCOUNT_COLORS } from "@t3tools/shared/accountRegistry";
import { msg, useGT, useMessages } from "gt-react";
import { createElement } from "react";

import { lucideIconByName } from "../../lib/lucideIconByName";
import { cn } from "../../lib/utils";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

function AccountIcon({ name }: { readonly name: AccountIconName }) {
  const icon = lucideIconByName(name);
  return icon ? createElement(icon, { className: "size-4" }) : null;
}

const iconLabels = {
  house: msg({ context: "account icon name" })`House`,
  leaf: msg({ context: "account icon name" })`Leaf`,
  briefcase: msg({ context: "account icon name" })`Briefcase`,
  zap: msg({ context: "account icon name" })`Zap`,
  feather: msg({ context: "account icon name" })`Feather`,
  star: msg({ context: "account icon name" })`Star`,
  flame: msg({ context: "account icon name" })`Flame`,
  sun: msg({ context: "account icon name" })`Sun`,
  moon: msg({ context: "account icon name" })`Moon`,
  cloud: msg({ context: "account icon name" })`Cloud`,
  mountain: msg({ context: "account icon name" })`Mountain`,
  anchor: msg({ context: "account icon name" })`Anchor`,
  rocket: msg({ context: "account icon name" })`Rocket`,
  gem: msg({ context: "account icon name" })`Gem`,
  heart: msg({ context: "account icon name" })`Heart`,
  shield: msg({ context: "account icon name" })`Shield`,
} satisfies Record<AccountIconName, unknown>;

export function AccountAppearancePicker({
  icon,
  color,
  colorUsers,
  onIconChange,
  onColorChange,
}: {
  readonly icon: AccountIconName;
  readonly color: AccountColor;
  /** Other accounts' labels by the colour they use, so a used swatch says whose it is. */
  readonly colorUsers: ReadonlyMap<AccountColor, string>;
  readonly onIconChange: (icon: AccountIconName) => void;
  readonly onColorChange: (color: AccountColor) => void;
}) {
  const gt = useGT();
  const resolve = useMessages();
  return (
    <>
      <span className="text-xs text-muted-foreground">{gt`Icon`}</span>
      <div className="flex flex-wrap gap-1" role="group" aria-label={gt`Icon for the account`}>
        {ACCOUNT_ICON_NAMES.map((name) => (
          <button
            key={name}
            type="button"
            aria-label={resolve(iconLabels[name])}
            aria-pressed={icon === name}
            className={cn(
              "flex size-7 items-center justify-center rounded-md border border-transparent text-muted-foreground outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
              icon === name && "border-border bg-accent text-foreground",
            )}
            onClick={() => onIconChange(name)}
          >
            <AccountIcon name={name} />
          </button>
        ))}
      </div>
      <span className="text-xs text-muted-foreground">{gt`Color`}</span>
      <div
        className="flex flex-wrap items-center gap-1.5"
        role="group"
        aria-label={gt`Color for the account`}
      >
        {ACCOUNT_COLORS.map((option) => {
          const user = colorUsers.get(option);
          const swatch = (
            <button
              key={option}
              type="button"
              aria-label={user ? gt`${{ color: option }}, used by ${{ account: user }}` : option}
              aria-pressed={color === option}
              className={cn(
                "flex size-6 items-center justify-center rounded-full border border-transparent outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                color === option && "border-foreground/64",
              )}
              onClick={() => onColorChange(option)}
            >
              <span className="size-4 rounded-full" style={{ backgroundColor: option }} />
            </button>
          );
          return user ? (
            <SharedTooltipTrigger
              key={option}
              render={swatch}
              label={gt`Used by ${{ account: user }}`}
            />
          ) : (
            swatch
          );
        })}
      </div>
    </>
  );
}

/** The account's icon on its colour, the one place an account's colour appears. */
export function AccountSwatch({
  icon,
  color,
  size = "default",
}: {
  readonly icon: AccountIconName;
  readonly color: AccountColor;
  readonly size?: "default" | "lg";
}) {
  const glyph = lucideIconByName(icon);
  return (
    <span
      aria-hidden
      className={cn(
        "grid shrink-0 place-items-center",
        size === "lg" ? "size-8 rounded-lg" : "size-5 rounded-md",
      )}
      style={{
        // Undiluted, some of these colours fall below 3:1 on their own tint.
        color: `color-mix(in oklab, ${color} 75%, var(--foreground))`,
        backgroundColor: `color-mix(in oklab, ${color} 20%, transparent)`,
      }}
    >
      {glyph ? createElement(glyph, { className: size === "lg" ? "size-4" : "size-3" }) : null}
    </span>
  );
}
