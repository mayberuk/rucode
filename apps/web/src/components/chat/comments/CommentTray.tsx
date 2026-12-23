import { closestCenter, DndContext, PointerSensor, useSensor, useSensors } from "@dnd-kit/core";
import { restrictToFirstScrollableAncestor, restrictToVerticalAxis } from "@dnd-kit/modifiers";
import { SortableContext, useSortable, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { useNavigate } from "@tanstack/react-router";
import { Plural, T, useGT, Var } from "gt-react";
import {
  ChevronDownIcon,
  GripVerticalIcon,
  MessageSquareTextIcon,
  PencilIcon,
  XIcon,
} from "lucide-react";
import { useId, useState, type ComponentProps } from "react";

import { assistantCitationHighlights } from "~/lib/assistantCitationHighlights";
import { openAssistantCitation, sideChatParentId } from "~/lib/assistantCitationNavigation";
import { cn } from "~/lib/utils";
import { readThreadShell } from "~/state/entities";
import { Button } from "../../ui/button";
import { commentTraySummary, type HeldComment } from "./heldComments.logic";
import { useHeldCommentsStore } from "./heldCommentsStore";

function HeldCommentPip({ className, ...props }: ComponentProps<"span">) {
  return (
    <span
      className={cn(
        "inline-flex h-4 min-w-4 shrink-0 select-none items-center justify-center rounded-sm bg-primary/15 px-1 text-3xs/3.5 font-semibold text-foreground tabular-nums dark:bg-primary/40",
        className,
      )}
      {...props}
    />
  );
}

function Header({ className, ...props }: ComponentProps<"button">) {
  return (
    <button
      type="button"
      className={cn(
        "flex h-9 w-full cursor-pointer items-center gap-2 rounded-t-2xl ps-3 pe-2 text-start text-xs text-muted-foreground hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
        className,
      )}
      {...props}
    />
  );
}

function List({ className, ...props }: ComponentProps<"ol">) {
  return (
    <ol
      className={cn("max-h-[172px] overflow-y-auto overscroll-contain px-1.5 pb-1.5", className)}
      {...props}
    />
  );
}

interface TrayProps {
  threadKey: string;
  comments: ReadonlyArray<HeldComment>;
  collapsed: boolean;
  onExpand: () => void;
  onEdit: (comment: HeldComment) => void;
}

function Row({
  threadKey,
  comment,
  index,
  onEdit,
}: Pick<TrayProps, "threadKey" | "onEdit"> & {
  comment: HeldComment;
  index: number;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const { id, citation } = comment;
  const number = index + 1;
  const { setNodeRef, listeners, isDragging, transform } = useSortable({ id, transition: null });
  const jump = () => {
    const source = readThreadShell(scopeThreadRef(citation.environmentId, citation.threadId));
    openAssistantCitation(navigate, citation, sideChatParentId(source));
  };
  const remove = () => useHeldCommentsStore.getState().remove(threadKey, id);

  return (
    <li
      ref={setNodeRef}
      style={{ transform: CSS.Translate.toString(transform) }}
      className={cn(
        "group/comment relative flex items-start rounded-lg pe-1.5 hover:bg-accent/60 focus-within:bg-accent/60",
        isDragging && "z-10 opacity-40",
      )}
      onPointerEnter={() => assistantCitationHighlights.setHot(citation)}
      onPointerLeave={() => assistantCitationHighlights.setHot(null)}
    >
      <button
        type="button"
        {...listeners}
        className="flex min-w-0 flex-1 cursor-pointer items-start gap-2 rounded-lg py-1.5 ps-0.5 pe-2 text-start focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        aria-keyshortcuts="Alt+ArrowUp Alt+ArrowDown Delete Backspace"
        onClick={jump}
        onKeyDown={(event) => {
          if (event.key === "Delete" || event.key === "Backspace") {
            event.preventDefault();
            remove();
          } else if (event.altKey && (event.key === "ArrowUp" || event.key === "ArrowDown")) {
            event.preventDefault();
            useHeldCommentsStore
              .getState()
              .move(threadKey, id, index + (event.key === "ArrowUp" ? -1 : 1));
          }
        }}
      >
        <GripVerticalIcon
          aria-hidden
          className="h-5 w-3.5 shrink-0 cursor-grab touch-none text-muted-foreground opacity-0 group-focus-within/comment:opacity-70 group-hover/comment:opacity-70 pointer-coarse:opacity-70"
        />
        <HeldCommentPip className="mt-0.5">{number}</HeldCommentPip>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-xs text-muted-foreground">
            “{citation.text.trimEnd()}”
          </span>
          <span className="line-clamp-2 text-sm/[19px] wrap-anywhere whitespace-pre-wrap">
            {citation.comment}
          </span>
        </span>
      </button>
      <span className="mt-1.5 flex gap-0.5 opacity-0 transition-opacity duration-150 group-focus-within/comment:opacity-100 group-hover/comment:opacity-100 pointer-coarse:opacity-100 motion-reduce:transition-none">
        <Button
          variant="ghost-muted"
          size="icon-xs"
          aria-label={gt`Edit comment ${{ number }}`}
          onClick={() => {
            jump();
            onEdit(comment);
          }}
        >
          <PencilIcon />
        </Button>
        <Button
          variant="ghost-muted"
          size="icon-xs"
          aria-label={gt`Remove comment ${{ number }}`}
          onClick={remove}
        >
          <XIcon />
        </Button>
      </span>
    </li>
  );
}

const modifiers = [restrictToVerticalAxis, restrictToFirstScrollableAncestor];

export function CommentTray({ threadKey, comments, collapsed, onExpand, onEdit }: TrayProps) {
  const gt = useGT();
  const id = useId();
  const [open, setOpen] = useState(true);
  const expanded = open && !collapsed;
  const { comments: count, replies } = commentTraySummary(comments);
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 6 } }));

  return (
    <div className="border-b border-foreground/10" data-chat-composer-collapsed-controls="true">
      <Header
        aria-expanded={expanded}
        aria-controls={expanded ? id : undefined}
        onClick={() => {
          if (collapsed) onExpand();
          setOpen(!expanded);
        }}
      >
        <MessageSquareTextIcon className="size-3.5 shrink-0" aria-hidden />
        <span className="truncate">
          <T>
            <span className="font-medium text-foreground tabular-nums">
              <Var>{count}</Var>{" "}
              <Plural n={count} one="comment">
                comments
              </Plural>
            </span>{" "}
            on <Var>{replies}</Var>{" "}
            <Plural n={replies} one="reply">
              replies
            </Plural>
          </T>
        </span>
        {!expanded && (
          <span aria-hidden className="flex min-w-0 gap-1 overflow-x-auto">
            {comments.map(({ id }, index) => (
              <HeldCommentPip key={id}>{index + 1}</HeldCommentPip>
            ))}
          </span>
        )}
        <ChevronDownIcon
          aria-hidden
          className={cn("ms-auto size-3.5 shrink-0", expanded && "rotate-180")}
        />
      </Header>
      {expanded && (
        <DndContext
          sensors={sensors}
          modifiers={modifiers}
          collisionDetection={closestCenter}
          onDragEnd={({ active, over }) => {
            if (!over || active.id === over.id) return;
            const to = comments.findIndex((entry) => entry.id === over.id);
            useHeldCommentsStore.getState().move(threadKey, String(active.id), to);
          }}
        >
          <SortableContext
            items={comments.map(({ id }) => id)}
            strategy={verticalListSortingStrategy}
          >
            <List id={id} aria-label={gt`Comments to send`}>
              {comments.map((comment, index) => (
                <Row
                  key={comment.id}
                  threadKey={threadKey}
                  comment={comment}
                  index={index}
                  onEdit={onEdit}
                />
              ))}
            </List>
          </SortableContext>
        </DndContext>
      )}
    </div>
  );
}
