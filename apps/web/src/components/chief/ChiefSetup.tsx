import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { Link } from "@tanstack/react-router";
import { useGT, useMessages } from "gt-react";
import { ConciergeBellIcon } from "lucide-react";
import { type ReactNode, useId, useRef, useState } from "react";

import { CatalogCombobox } from "../settings/CatalogCombobox";
import { Button } from "../ui/button";
import { Radio, RadioGroup } from "../ui/radio-group";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import {
  isActingChief,
  type SetupAccount,
  type SetupChat,
  type SetupMachine,
} from "./chiefSetup.logic";

const NEW_CHAT = "new";

function Choices({
  label,
  value,
  options,
  disabled,
  onChange,
}: {
  label: string;
  value: string;
  options: ReadonlyArray<{ readonly id: string; readonly name: string; readonly note?: string }>;
  disabled?: boolean;
  onChange: (id: string) => void;
}) {
  return (
    <RadioGroup
      aria-label={label}
      value={value}
      onValueChange={(next) => onChange(next as string)}
      disabled={disabled ?? false}
    >
      {options.map(({ id, name, note }) => (
        <label
          key={id}
          className="flex min-w-0 cursor-pointer items-center gap-3 text-sm pointer-coarse:min-h-11"
        >
          <Radio value={id} />
          <span className="min-w-0 flex-1 wrap-anywhere font-medium">{name}</span>
          {note ? <span className="shrink-0 text-xs text-muted-foreground">{note}</span> : null}
        </label>
      ))}
    </RadioGroup>
  );
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-2">
      <span className="text-xs text-muted-foreground">{label}</span>
      {children}
    </div>
  );
}

/** What is already picked, on one line, with the way to pick something else behind "Change". */
function Picked({ text, children }: { text: string; children: ReactNode }) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const id = useId();
  return (
    <div className="flex flex-col gap-4 py-2">
      <div className="flex min-w-0 items-center gap-3 text-sm">
        <span id={id} className="min-w-0 flex-1 wrap-anywhere text-muted-foreground">
          {text}
        </span>
        {children ? (
          <Button
            size="xs"
            variant="ghost"
            aria-expanded={open}
            aria-describedby={id}
            onClick={() => setOpen(!open)}
          >
            {open ? gt`Close` : gt`Change`}
          </Button>
        ) : null}
      </div>
      {open && children ? <div className="flex flex-col gap-4 pb-2">{children}</div> : null}
    </div>
  );
}

export function ChiefSetup({
  machines,
  machineId,
  onMachine,
  busy = false,
  children,
}: {
  machines: ReadonlyArray<SetupMachine>;
  machineId: EnvironmentId;
  onMachine: (environmentId: EnvironmentId) => void;
  /** A request is on its way, so a second machine must not be able to send another. */
  busy?: boolean;
  children: ReactNode;
}) {
  const gt = useGT();
  return (
    <div className="flex w-full max-w-md flex-col gap-5">
      <div className="flex flex-col gap-2">
        <ConciergeBellIcon aria-hidden className="size-6 text-muted-foreground" />
        <h1 className="text-lg font-semibold">
          {machines.length > 1 ? gt`Where should Chief run?` : gt`Set up Chief`}
        </h1>
      </div>
      {machines.length > 1 ? (
        <Choices
          label={gt`Machine`}
          value={machineId}
          options={machines.map(({ environmentId, name }) => ({
            id: environmentId,
            name: name ?? gt`Laptop`,
          }))}
          disabled={busy}
          onChange={(id) => onMachine(id as EnvironmentId)}
        />
      ) : null}
      {children}
    </div>
  );
}

/** Sends one request at a time, and keeps the reason when it fails. */
function useRequest(onBusy?: (busy: boolean) => void) {
  const gt = useGT();
  const m = useMessages();
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  // State alone lets a second press through before the button re-renders as disabled.
  const sending = useRef(false);
  const send = async (request: () => Promise<void>) => {
    if (sending.current) return;
    sending.current = true;
    setPending(true);
    onBusy?.(true);
    setFailure(null);
    try {
      await request();
    } catch (error) {
      sending.current = false;
      setPending(false);
      onBusy?.(false);
      setFailure(
        errorDisplayMessage(error, m) ?? (typeof error === "string" ? error : gt`Setup failed`),
      );
    }
  };
  return { pending, failure, send };
}

function ChatPicker({
  chats,
  value,
  disabled,
  onChange,
}: {
  chats: ReadonlyArray<{ readonly id: string; readonly name: string; readonly detail?: string }>;
  value: string;
  disabled: boolean;
  onChange: (id: string) => void;
}) {
  const gt = useGT();
  return (
    <CatalogCombobox
      label={gt`Chat`}
      placeholder={gt`Choose a chat`}
      empty={gt`No chats found`}
      items={chats}
      value={value}
      onChange={onChange}
      disabled={disabled}
      showIds={false}
      touchRows
      fitInput
    />
  );
}

/** What stands above the button: what choosing a watched chat ends, and why the last press failed. */
function BeforeSending({ watched, failure }: { watched: boolean; failure: string | null }) {
  const gt = useGT();
  return (
    <>
      {watched ? (
        <p className="text-sm text-muted-foreground">{gt`The coordinator stops watching it.`}</p>
      ) : null}
      {failure === null ? null : (
        <p role="alert" className="wrap-anywhere text-sm text-destructive-foreground">
          {failure}
        </p>
      )}
    </>
  );
}

/** The coordinator's list failed to load, so which chats can be offered is unknown. */
export function ChatsFailed({ detail, retry }: { detail: string; retry: () => void }) {
  const gt = useGT();
  return (
    <div className="flex flex-col items-start gap-2">
      <p role="alert" className="wrap-anywhere text-sm text-destructive-foreground">
        {detail}
      </p>
      <Button size="sm" variant="outline" onClick={retry}>
        {gt`Try again`}
      </Button>
    </div>
  );
}

/** Replaces Chief's chat, which only an existing chat can do. */
export function ChiefChatChooser({
  chats,
  onAdopt,
}: {
  chats: ReadonlyArray<SetupChat>;
  onAdopt: (threadId: string) => Promise<void>;
}) {
  const gt = useGT();
  const { pending, failure, send } = useRequest();
  const [chatId, setChatId] = useState("");
  const chat = chats.find(({ id }) => id === chatId);
  return (
    <div className="flex flex-col gap-5">
      <ChatPicker chats={chats} value={chatId} onChange={setChatId} disabled={pending} />
      <BeforeSending watched={chat?.watched === true} failure={failure} />
      <Button
        disabled={pending || chat === undefined}
        onClick={() => (chat ? void send(() => onAdopt(chat.id)) : undefined)}
      >
        {gt`Use this chat`}
      </Button>
    </div>
  );
}

/** Chief's chat, account and model on the chosen machine, each already picked. */
export function ChiefSetupOn({
  chats,
  accounts,
  onAdopt,
  onCreate,
  onBusy,
}: {
  onBusy?: (busy: boolean) => void;
  /** The chats that can become Chief, in the order offered. */
  chats: ReadonlyArray<SetupChat>;
  /** The account that suits the machine comes first. */
  accounts: ReadonlyArray<SetupAccount>;
  onAdopt: (threadId: string) => Promise<void>;
  onCreate: (input: { providerInstanceId: string; model: string }) => Promise<void>;
}) {
  const gt = useGT();
  const [chatId, setChatId] = useState<string | null>(null);
  const [accountId, setAccountId] = useState<string | null>(null);
  const [modelSlug, setModelSlug] = useState<string | null>(null);
  const { pending, failure, send } = useRequest(onBusy);
  const nameOf = ({ name, personal, product }: SetupAccount) =>
    name ?? (personal ? gt`Personal ${{ product }}` : gt`Work ${{ product }}`);
  const first = chats[0];
  const chat =
    chatId === null
      ? first && isActingChief(first)
        ? first
        : undefined
      : chats.find(({ id }) => id === chatId);
  const account =
    (chat
      ? accounts.find(
          ({ id, providerInstanceId }) =>
            id === chat.poolId || providerInstanceId === chat.instanceId,
        )
      : accounts.find(({ id }) => id === accountId)) ?? (chat ? undefined : accounts[0]);
  const model =
    account?.models.find(({ slug }) => slug === (chat ? chat.model : modelSlug)) ??
    (chat ? undefined : account?.models[0]);

  const submit = () =>
    send(async () => {
      if (chat) await onAdopt(chat.id);
      else if (account && model) {
        await onCreate({ providerInstanceId: account.providerInstanceId, model: model.slug });
      }
    });

  if (!chat && !model) {
    return <Button render={<Link to="/settings/providers" />}>{gt`Provider settings`}</Button>;
  }
  const uses =
    account && model ? gt`Uses ${{ account: nameOf(account) }}, ${{ model: model.name }}` : null;
  return (
    <>
      <div className="flex flex-col divide-y divide-border border-y border-border">
        {chats.length > 0 ? (
          <Picked
            key={chat?.id ?? NEW_CHAT}
            text={chat ? gt`Continues your chat “${{ chat: chat.name }}”` : gt`Starts a new chat`}
          >
            <Field label={gt`Chat`}>
              <ChatPicker
                chats={[{ id: NEW_CHAT, name: gt`New chat` }, ...chats]}
                value={chat?.id ?? NEW_CHAT}
                onChange={setChatId}
                disabled={pending}
              />
            </Field>
          </Picked>
        ) : null}
        {uses === null ? null : (
          <Picked text={uses}>
            {chat || !account || !model ? null : (
              <>
                <Field label={gt`Account`}>
                  <Choices
                    label={gt`Account`}
                    value={account.id}
                    options={accounts.map((option) => ({
                      id: option.id,
                      name: nameOf(option),
                      ...(option.capped ? {} : { note: gt`Can use more per reply` }),
                    }))}
                    disabled={pending}
                    onChange={(id) => {
                      setAccountId(id);
                      setModelSlug(null);
                    }}
                  />
                </Field>
                <Field label={gt`Model`}>
                  <Select value={model.slug} onValueChange={setModelSlug} disabled={pending}>
                    <SelectTrigger aria-label={gt`Model`}>
                      <SelectValue>{model.name}</SelectValue>
                    </SelectTrigger>
                    <SelectPopup alignItemWithTrigger={false}>
                      {account.models.map(({ slug, name }) => (
                        <SelectItem key={slug} value={slug} className="pointer-coarse:min-h-11">
                          {name}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                </Field>
              </>
            )}
          </Picked>
        )}
      </div>
      <BeforeSending watched={chat?.watched === true} failure={failure} />
      <Button disabled={pending} onClick={() => void submit()}>
        {chat ? gt`Use this chat` : gt`Set up Chief`}
      </Button>
    </>
  );
}
