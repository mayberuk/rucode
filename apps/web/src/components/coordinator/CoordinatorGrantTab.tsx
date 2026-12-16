import type { EnvironmentId, GrantAction, GrantEntry } from "@t3tools/contracts";
import { useGT } from "gt-react";
import {
  CircleDollarSignIcon,
  GlobeIcon,
  KeyRoundIcon,
  LockIcon,
  OctagonXIcon,
  PencilIcon,
  PlayIcon,
  RotateCwIcon,
  SendIcon,
  SplitIcon,
  Trash2Icon,
  UploadIcon,
  type LucideIcon,
} from "lucide-react";
import { useState } from "react";

import { upsertCoordinatorGrantEntry } from "../../rpc/coordinator";
import { useAtomCommand } from "../../state/use-atom-command";
import { PullRequestGlyph } from "../pullRequest/pullRequestIcons";
import { SettingsSection } from "../settings/settingsLayout";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Switch } from "../ui/switch";
import { Textarea } from "../ui/textarea";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import {
  FeedNotice,
  ReconnectingGate,
  RowNotice,
  SectionHeading,
  TabSkeleton,
  useRowCommand,
} from "./CoordinatorRulesTab";
import type { SettledFeed } from "./coordinatorView.logic";
import { UnknownSince } from "./UnknownSince";
import { CoordinatorReadOnlyProvider, useCoordinatorReadOnly } from "./coordinatorReadOnly";
import { useCoordinatorFeed } from "./useCoordinator";

const PERMISSIONS_SECTION_ID = "coordinator-permissions";

const GRANT_ICONS: Record<GrantAction, LucideIcon> = {
  merge: PullRequestGlyph.merged,
  publish: UploadIcon,
  "answer-dispatch-decision": SplitIcon,
  "restart-rucode": RotateCwIcon,
  "start-driver": PlayIcon,
  "stop-process": OctagonXIcon,
  "raise-spend-ceiling": CircleDollarSignIcon,
  "open-draft-pull-request": PullRequestGlyph.draft,
  "delete-own-creation": Trash2Icon,
  secrets: KeyRoundIcon,
  "merge-outside-grant": PullRequestGlyph.merged,
  "post-in-your-name": SendIcon,
  "make-public": GlobeIcon,
  "spend-beyond-limit": CircleDollarSignIcon,
  "edit-in-overseen-worktree": PencilIcon,
};

const saidOnText = (saidOn: string) =>
  new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", timeZone: "UTC" }).format(
    new Date(`${saidOn}T00:00:00Z`),
  );

const entryInput = (
  entry: GrantEntry,
  patch: Partial<Pick<GrantEntry, "enabled" | "label" | "words">>,
) => ({
  id: entry.id,
  section: entry.section,
  action: entry.action,
  label: patch.label ?? entry.label,
  words: patch.words ?? entry.words,
  saidOn: entry.saidOn,
  limits: entry.limits,
  enabled: patch.enabled ?? entry.enabled,
});

const ROW_GRID =
  "grid grid-cols-[1rem_minmax(0,1fr)_auto_auto] items-center gap-x-2.5 gap-y-0.5 px-4 py-2";

function LimitChips({ entry }: { readonly entry: GrantEntry }) {
  const gt = useGT();
  const { repositories, maxRaiseFraction, requireIdle } = entry.limits;
  const hasRepositories = repositories !== undefined && repositories.length > 0;
  if (!hasRepositories && maxRaiseFraction === undefined && requireIdle === undefined) return null;

  return (
    <span className="col-start-2 col-end-[-1] flex flex-wrap gap-1">
      {hasRepositories
        ? repositories.map((repository) => (
            <Badge key={repository} variant="outline" size="sm" data-limit="repository">
              {repository}
            </Badge>
          ))
        : null}
      {maxRaiseFraction === undefined ? null : (
        <Badge variant="outline" size="sm" data-limit="raise">
          {gt`≤ +${{ percent: Math.round(maxRaiseFraction * 100) }}%`}
        </Badge>
      )}
      {requireIdle === undefined ? null : (
        <Tooltip>
          <TooltipTrigger
            delay={200}
            render={<Badge variant="outline" size="sm" data-limit="idle" tabIndex={0} />}
          >
            {gt`when idle`}
          </TooltipTrigger>
          <TooltipPopup>
            {requireIdle === "no-pending-wait-or-subagent"
              ? gt`Only when no wait or subagent is pending`
              : gt`Only when no run is mid-step`}
          </TooltipPopup>
        </Tooltip>
      )}
    </span>
  );
}

function EditEntryDialog({
  entry,
  feed,
  environmentId,
  onClose,
}: {
  readonly entry: GrantEntry;
  readonly feed: SettledFeed;
  readonly environmentId: EnvironmentId;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const [label, setLabel] = useState(entry.label);
  const [words, setWords] = useState(entry.words);
  const command = useRowCommand(feed.snapshot.generatedAt);
  const upsert = useAtomCommand(upsertCoordinatorGrantEntry, { reportFailure: false });
  const readOnly = useCoordinatorReadOnly();
  const lost = feed.kind === "lost";
  const canSave = label.trim() !== "" && words.trim() !== "" && !lost && !readOnly && !command.busy;

  const save = async () => {
    const accepted = await command.run(() =>
      upsert({
        environmentId,
        input: entryInput(entry, { label: label.trim(), words: words.trim() }),
      }),
    );
    if (accepted) onClose();
  };

  return (
    <Dialog open onOpenChange={(open) => (open ? undefined : onClose())}>
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>{gt`Edit what I may do`}</DialogTitle>
        </DialogHeader>
        <DialogPanel>
          <div className="grid gap-3">
            <div className="grid gap-1.5">
              <Label htmlFor={`grant-label-${entry.id}`}>{gt`Label`}</Label>
              <Input
                id={`grant-label-${entry.id}`}
                maxLength={80}
                value={label}
                onChange={(event) => setLabel(event.target.value)}
              />
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor={`grant-words-${entry.id}`}>{gt`Your words`}</Label>
              <Textarea
                id={`grant-words-${entry.id}`}
                maxLength={500}
                value={words}
                onChange={(event) => setWords(event.target.value)}
              />
            </div>
            <RowNotice notice={command.notice} retry={command.retry} />
          </div>
        </DialogPanel>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            {gt`Cancel`}
          </Button>
          <Button disabled={!canSave} onClick={() => void save()}>
            {gt`Save`}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

function EditButton({
  entry,
  lost,
  onEdit,
}: {
  readonly entry: GrantEntry;
  readonly lost: boolean;
  readonly onEdit: () => void;
}) {
  const gt = useGT();
  const readOnly = useCoordinatorReadOnly();
  return (
    <ReconnectingGate lost={lost}>
      <Button
        size="icon-xs"
        variant="ghost"
        disabled={lost || readOnly}
        aria-label={gt`Edit ${{ label: entry.label }}`}
        onClick={onEdit}
      >
        <PencilIcon />
      </Button>
    </ReconnectingGate>
  );
}

function AllowedRow({
  entry,
  feed,
  environmentId,
  editing,
}: {
  readonly entry: GrantEntry;
  readonly feed: SettledFeed;
  readonly environmentId: EnvironmentId;
  readonly editing: boolean;
}) {
  const gt = useGT();
  const lost = feed.kind === "lost";
  const [dialogOpen, setDialogOpen] = useState(false);
  const command = useRowCommand(feed.snapshot.generatedAt);
  const upsert = useAtomCommand(upsertCoordinatorGrantEntry, { reportFailure: false });
  const readOnly = useCoordinatorReadOnly();
  const Icon = GRANT_ICONS[entry.action];
  const dim = !lost && !entry.enabled;

  return (
    <div
      data-grant={entry.id}
      data-enabled={lost ? undefined : String(entry.enabled)}
      className={ROW_GRID}
    >
      <Icon aria-hidden className={`size-4 text-icon-muted ${dim ? "opacity-50" : ""}`} />
      <Tooltip>
        <TooltipTrigger
          delay={200}
          render={
            <span
              tabIndex={0}
              className={`truncate text-sm font-medium ${dim ? "opacity-50" : ""}`}
            />
          }
        >
          {entry.label}
        </TooltipTrigger>
        <TooltipPopup>{`“${entry.words}” · ${saidOnText(entry.saidOn)}`}</TooltipPopup>
      </Tooltip>
      {lost ? (
        <UnknownSince since={feed.snapshot.generatedAt} source="coordinator" />
      ) : (
        <Tooltip>
          <TooltipTrigger
            delay={200}
            render={
              <span
                tabIndex={0}
                data-used-today=""
                className={`inline-grid h-[18px] min-w-5 place-items-center rounded-full px-1.5 text-2xs tabular-nums ${
                  entry.usedToday === 0 ? "text-muted-foreground opacity-70" : "bg-foreground/10"
                }`}
              />
            }
          >
            {entry.usedToday}
          </TooltipTrigger>
          <TooltipPopup>{gt`Used ${{ count: entry.usedToday }} today`}</TooltipPopup>
        </Tooltip>
      )}
      <span className="inline-flex items-center gap-1">
        {editing ? (
          <EditButton entry={entry} lost={lost} onEdit={() => setDialogOpen(true)} />
        ) : null}
        <ReconnectingGate lost={lost}>
          <Switch
            aria-label={entry.label}
            size="sm"
            mixed={lost}
            disabled={lost || readOnly || command.busy}
            checked={lost ? false : entry.enabled}
            onCheckedChange={(enabled) =>
              void command.run(() =>
                upsert({ environmentId, input: entryInput(entry, { enabled }) }),
              )
            }
          />
        </ReconnectingGate>
      </span>
      {lost ? null : <LimitChips entry={entry} />}
      <RowNotice notice={command.notice} retry={command.retry} />
      {dialogOpen ? (
        <EditEntryDialog
          entry={entry}
          feed={feed}
          environmentId={environmentId}
          onClose={() => setDialogOpen(false)}
        />
      ) : null}
    </div>
  );
}

function YoursRow({
  entry,
  feed,
  environmentId,
  editing,
}: {
  readonly entry: GrantEntry;
  readonly feed: SettledFeed;
  readonly environmentId: EnvironmentId;
  readonly editing: boolean;
}) {
  const [dialogOpen, setDialogOpen] = useState(false);
  const lost = feed.kind === "lost";

  return (
    <div
      data-grant={entry.id}
      className="flex items-center gap-2.5 px-4 py-2 text-sm text-muted-foreground"
    >
      <LockIcon aria-hidden className="size-3.5 shrink-0 opacity-70" />
      <span className="min-w-0 flex-1 truncate">{entry.label}</span>
      {editing ? <EditButton entry={entry} lost={lost} onEdit={() => setDialogOpen(true)} /> : null}
      {dialogOpen ? (
        <EditEntryDialog
          entry={entry}
          feed={feed}
          environmentId={environmentId}
          onClose={() => setDialogOpen(false)}
        />
      ) : null}
    </div>
  );
}

function GrantBody({
  feed,
  environmentId,
}: {
  readonly feed: SettledFeed;
  readonly environmentId: EnvironmentId;
}) {
  const gt = useGT();
  const [editing, setEditing] = useState(false);
  const readOnly = useCoordinatorReadOnly();
  const lost = feed.kind === "lost";
  const entries = feed.snapshot.grant.filter((entry) => entry.retiredAt === null);
  const allowed = entries.filter((entry) => entry.section === "without-asking");
  const yours = entries.filter((entry) => entry.section === "still-yours");

  return (
    <SettingsSection
      id={PERMISSIONS_SECTION_ID}
      title={gt`Permissions`}
      description={
        <span className="inline-flex items-center gap-1.5">
          <LockIcon aria-hidden className="size-3" />
          {gt`you set · agents read-only`}
        </span>
      }
      headerAction={
        <CoordinatorReadOnlyProvider value={readOnly && !editing}>
          <ReconnectingGate lost={lost && !editing}>
            <Button
              size="xs"
              variant="outline"
              disabled={!editing && (lost || readOnly)}
              aria-pressed={editing}
              onClick={() => setEditing(!editing)}
            >
              <PencilIcon />
              {editing ? gt`Done` : gt`Edit`}
            </Button>
          </ReconnectingGate>
        </CoordinatorReadOnlyProvider>
      }
    >
      <SectionHeading title={gt`Without asking`} count={allowed.length} aside={gt`used today`} />
      {allowed.map((entry) => (
        <AllowedRow
          key={entry.id}
          entry={entry}
          feed={feed}
          environmentId={environmentId}
          editing={editing}
        />
      ))}

      <SectionHeading title={gt`Still yours`} count={yours.length} />
      {yours.map((entry) => (
        <YoursRow
          key={entry.id}
          entry={entry}
          feed={feed}
          environmentId={environmentId}
          editing={editing}
        />
      ))}
    </SettingsSection>
  );
}

export function CoordinatorGrantTab({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const feed = useCoordinatorFeed(environmentId);

  if (feed.kind === "live" || feed.kind === "lost") {
    return <GrantBody feed={feed} environmentId={environmentId} />;
  }
  return (
    <SettingsSection id={PERMISSIONS_SECTION_ID} title={gt`Permissions`}>
      {feed.kind === "loading" ? <TabSkeleton /> : <FeedNotice feed={feed} />}
    </SettingsSection>
  );
}
