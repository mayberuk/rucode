import type { AccountKeepAmount } from "@t3tools/contracts/accountPools";
import { useMessages } from "gt-react";
import { MinusIcon, PlusIcon } from "lucide-react";
import { useSyncExternalStore } from "react";
import { Button } from "~/components/ui/button";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "~/components/ui/select";
import { Switch } from "~/components/ui/switch";
import { accountPoolCopy as copy } from "~/state/accountPoolCopy";

function subscribeViewport(listener: () => void) {
  const viewport = window.visualViewport;
  viewport?.addEventListener("resize", listener);
  viewport?.addEventListener("scroll", listener);
  return () => {
    viewport?.removeEventListener("resize", listener);
    viewport?.removeEventListener("scroll", listener);
  };
}
function keyboardInset() {
  const viewport = window.visualViewport;
  return viewport ? Math.max(0, window.innerHeight - viewport.height - viewport.offsetTop) : 0;
}

export function useKeyboardInset() {
  return useSyncExternalStore(subscribeViewport, keyboardInset);
}

export function SettingSwitch({
  label,
  description,
  checked,
  disabled,
  onChange,
}: {
  label: string;
  description?: string;
  checked: boolean;
  disabled: boolean;
  onChange: (next: boolean) => void;
}) {
  return (
    <label className="flex min-h-11 cursor-pointer items-center justify-between gap-2 sm:min-h-9">
      <span>
        {label}
        {description && <span className="block text-xs text-foreground/80">{description}</span>}
      </span>
      <Switch
        aria-label={label}
        checked={checked}
        disabled={disabled}
        onCheckedChange={(value) => onChange(value)}
      />
    </label>
  );
}

export function KeepAmount({
  keep,
  disabled,
  onChange,
}: {
  keep: AccountKeepAmount;
  disabled: boolean;
  onChange: (keep: AccountKeepAmount) => void;
}) {
  const m = useMessages();
  if (keep._tag !== "percent") return null;
  const change = (left: number) => onChange({ _tag: "percent", left });
  return (
    <div
      role="group"
      aria-label={m(copy.poolDetails.keepAtLeast)}
      className="flex min-h-12 items-center justify-between gap-1"
    >
      <span>
        {m(copy.poolDetails.keepAtLeast)}
        <span className="block text-xs text-foreground/80">{m(copy.poolDetails.keepMeans)}</span>
      </span>
      <div className="flex shrink-0 items-center gap-1">
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label={m(copy.poolDetails.less)}
          disabled={disabled || keep.left === 0}
          onClick={() => change(keep.left - 1)}
        >
          <MinusIcon />
        </Button>
        <span className="min-w-14 text-center font-medium tabular-nums">
          {m(copy.accountDetails.left(keep.left))}
        </span>
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label={m(copy.poolDetails.more)}
          disabled={disabled || keep.left >= 95}
          onClick={() => change(keep.left + 1)}
        >
          <PlusIcon />
        </Button>
      </div>
    </div>
  );
}

export function Choice<Value extends string>({
  label,
  placeholder = label,
  value,
  items,
  disabled,
  onChange,
}: {
  label: string;
  placeholder?: string;
  value: Value | null;
  items: ReadonlyArray<{ value: Value; label: string }>;
  disabled: boolean;
  onChange: (next: Value) => void;
}) {
  return (
    <Select<Value>
      value={value}
      disabled={disabled}
      items={items}
      onValueChange={(next) => {
        if (next !== null && next !== value) onChange(next);
      }}
    >
      <SelectTrigger aria-label={label}>
        <SelectValue dir="auto" placeholder={placeholder} />
      </SelectTrigger>
      <SelectPopup>
        {items.map((item) => (
          <SelectItem key={item.value} value={item.value}>
            <span dir="auto" className="block max-w-64 wrap-break-word whitespace-normal">
              {item.label}
            </span>
          </SelectItem>
        ))}
      </SelectPopup>
    </Select>
  );
}
