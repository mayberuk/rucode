import type { NoteKind } from "@t3tools/contracts/note";
import { useGT } from "gt-react";
import { ChevronDownIcon } from "lucide-react";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "~/components/ui/menu";

export function NoteKindBadge({ kind }: { kind: NoteKind }) {
  const gt = useGT();
  return kind === "problem" ? <Badge variant="warning">{gt`Problem`}</Badge> : null;
}

export function NoteKindMenu(props: {
  kind: NoteKind;
  disabled: boolean;
  onChange: (kind: NoteKind) => void;
}) {
  const gt = useGT();
  if (props.kind !== "problem") {
    return (
      <Button
        size="xs"
        variant="ghost-muted"
        disabled={props.disabled}
        onClick={() => props.onChange("problem")}
      >
        {gt`Mark as problem`}
      </Button>
    );
  }
  return (
    <Menu>
      <MenuTrigger
        disabled={props.disabled}
        render={<Badge render={<button type="button" />} variant="warning" size="control" />}
      >
        {gt`Problem`} <ChevronDownIcon aria-hidden />
      </MenuTrigger>
      <MenuPopup align="start">
        <MenuItem onClick={() => props.onChange("idea")}>{gt`Remove problem label`}</MenuItem>
      </MenuPopup>
    </Menu>
  );
}
