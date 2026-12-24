import { T, useGT } from "gt-react";
import { FileIcon, FolderIcon, KeyRoundIcon, NotebookPenIcon, PaperclipIcon } from "lucide-react";

import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuShortcut, MenuTrigger } from "../ui/menu";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { composerFloatingLayerProps } from "./composerEventScope";

export function ComposerAttachButton({
  onOpenPicker,
  onPickFolder,
  onAddSecret,
  onPickNote,
  noteShortcutLabel,
}: {
  readonly onOpenPicker: () => void;
  readonly onPickFolder?: (() => void) | undefined;
  /** Present when the environment can keep a key out of chat. */
  readonly onAddSecret?: (() => void) | undefined;
  readonly onPickNote?: (() => void) | undefined;
  readonly noteShortcutLabel?: string | null;
}) {
  const gt = useGT();
  // The clip's weight sits in its upper loop; 1px down reads as centered on the row.
  const icon = <PaperclipIcon className="translate-y-px" />;
  if (onPickFolder === undefined && onAddSecret === undefined && onPickNote === undefined) {
    return (
      <SharedTooltipTrigger
        render={
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            onPointerDown={(event) => event.preventDefault()}
            onClick={onOpenPicker}
            aria-label={gt`Attach files`}
          />
        }
        label={
          <>
            <T>Attach files</T>
          </>
        }
      >
        {icon}
      </SharedTooltipTrigger>
    );
  }
  const label =
    onAddSecret !== undefined
      ? onPickFolder === undefined && onPickNote === undefined
        ? gt`Attach files or a secret`
        : gt`Attach`
      : onPickNote === undefined
        ? gt`Attach files or a folder`
        : onPickFolder === undefined
          ? gt`Attach files or a note`
          : gt`Attach files, a folder or a note`;
  return (
    <Menu>
      <SharedTooltipTrigger
        render={
          <MenuTrigger
            render={
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-label={label}
                data-composer-attach-trigger="true"
              />
            }
          />
        }
        label={label}
      >
        {icon}
      </SharedTooltipTrigger>
      <MenuPopup align="start" {...composerFloatingLayerProps}>
        <MenuItem onClick={onOpenPicker}>
          <FileIcon />
          <T context="attach menu item, opens a file picker">Files…</T>
        </MenuItem>
        {onPickFolder !== undefined && (
          <MenuItem onClick={onPickFolder}>
            <FolderIcon />
            <T context="attach menu item, opens a folder picker">Folder…</T>
          </MenuItem>
        )}
        {onAddSecret !== undefined && (
          <MenuItem onClick={onAddSecret}>
            <KeyRoundIcon />
            <T context="attach menu item, opens a dialog to add an API key or password to the message">
              Secret…
            </T>
          </MenuItem>
        )}
        {onPickNote !== undefined && (
          <>
            <MenuSeparator />
            <MenuItem onClick={onPickNote}>
              <NotebookPenIcon />
              <T context="attach menu item, opens a note picker">Note…</T>
              {noteShortcutLabel && <MenuShortcut>{noteShortcutLabel}</MenuShortcut>}
            </MenuItem>
          </>
        )}
      </MenuPopup>
    </Menu>
  );
}
