import type { NoteKind } from "@t3tools/contracts/note";
import { useGT } from "gt-react";
import { ChevronDownIcon } from "lucide-react";
import { Badge } from "~/components/ui/badge";
import { Menu, MenuPopup, MenuRadioGroup, MenuRadioItem, MenuTrigger } from "~/components/ui/menu";

export function NoteKindBadge({ kind }: { kind: NoteKind }) {
  const gt = useGT();
  return (
    <Badge variant={kind === "problem" ? "warning" : "info"}>
      {kind === "problem" ? gt`Problem` : gt`Idea`}
    </Badge>
  );
}

export function NoteKindMenu(props: {
  kind: NoteKind;
  disabled: boolean;
  onChange: (kind: NoteKind) => void;
}) {
  const gt = useGT();
  const { kind } = props;
  return (
    <Menu>
      <MenuTrigger
        disabled={props.disabled}
        render={
          <Badge
            render={<button type="button" />}
            variant={kind === "problem" ? "warning" : "info"}
            size="control"
          />
        }
      >
        {kind === "problem" ? gt`Problem` : gt`Idea`} <ChevronDownIcon aria-hidden />
      </MenuTrigger>
      <MenuPopup align="start">
        <MenuRadioGroup
          value={kind}
          onValueChange={(value) => {
            if ((value === "idea" || value === "problem") && value !== kind) props.onChange(value);
          }}
        >
          <MenuRadioItem closeOnClick value="problem">{gt`Problem`}</MenuRadioItem>
          <MenuRadioItem closeOnClick value="idea">{gt`Idea`}</MenuRadioItem>
        </MenuRadioGroup>
      </MenuPopup>
    </Menu>
  );
}
