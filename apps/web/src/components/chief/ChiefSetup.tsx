import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import type { ThreadId } from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import { ConciergeBellIcon } from "lucide-react";
import { useRef, useState } from "react";

import { CatalogCombobox } from "../settings/CatalogCombobox";
import { Button } from "../ui/button";
import { Radio, RadioGroup } from "../ui/radio-group";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";

export function ChiefSetup({
  chats,
  providers,
  onAdopt,
  onCreate,
}: {
  /** The chats that can become Chief, in the order offered. */
  chats: ReadonlyArray<{
    readonly id: ThreadId;
    readonly name: string;
    readonly watched?: boolean;
  }>;
  providers: ReadonlyArray<{
    readonly id: string;
    readonly name: string;
    readonly enforcesLimits: boolean;
    readonly models: ReadonlyArray<{ readonly slug: string; readonly name: string }>;
  }>;
  onAdopt: (threadId: ThreadId) => Promise<void>;
  /** Absent when replacing Chief, which only an existing chat can do. */
  onCreate?: (input: { providerInstanceId: string; model: string }) => Promise<void>;
}) {
  const gt = useGT();
  const m = useMessages();
  const ordered = providers.toSorted(
    (left, right) => Number(right.enforcesLimits) - Number(left.enforcesLimits),
  );
  const [providerId, setProviderId] = useState<string | null>(null);
  const [modelSlug, setModelSlug] = useState<string | null>(null);
  const [chatId, setChatId] = useState("");
  const [wantsNew, setWantsNew] = useState(false);
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  // State alone lets a second press through before the button re-renders as disabled.
  const sending = useRef(false);
  const provider = ordered.find(({ id }) => id === providerId) ?? ordered[0];
  const model = provider?.models.find(({ slug }) => slug === modelSlug) ?? provider?.models[0];

  const chat = chats.find(({ id }) => id === chatId);
  const picking = onCreate === undefined || (chats.length > 0 && !wantsNew);

  const send = async (request: () => Promise<void>) => {
    if (sending.current) return;
    sending.current = true;
    setPending(true);
    setFailure(null);
    try {
      await request();
    } catch (error) {
      sending.current = false;
      setPending(false);
      setFailure(
        errorDisplayMessage(error, m) ?? (typeof error === "string" ? error : gt`Setup failed`),
      );
    }
  };

  const offer = (next: boolean) => {
    setFailure(null);
    setWantsNew(next);
  };
  const alert =
    failure === null ? null : (
      <p role="alert" className="wrap-anywhere text-sm text-destructive-foreground">
        {failure}
      </p>
    );

  return (
    <div className="flex w-full max-w-md flex-col gap-5">
      {onCreate ? (
        <div className="flex flex-col gap-2">
          <ConciergeBellIcon aria-hidden className="size-6 text-muted-foreground" />
          <h1 className="text-lg font-semibold">
            <T>One agent to talk to</T>
          </h1>
        </div>
      ) : null}
      {picking ? (
        <>
          <CatalogCombobox
            label={gt`Chat`}
            placeholder={gt`Choose a chat`}
            empty={gt`No chats found`}
            items={chats}
            value={chatId}
            onChange={setChatId}
            disabled={pending}
            showIds={false}
            touchRows
          />
          {chat?.watched ? (
            <p className="text-sm text-muted-foreground">
              <T>The coordinator stops watching it.</T>
            </p>
          ) : null}
          {alert}
          <Button
            disabled={pending || chat === undefined}
            onClick={() => (chat ? void send(() => onAdopt(chat.id)) : undefined)}
          >
            <T>Use this chat</T>
          </Button>
          {onCreate ? (
            <Button variant="outline" disabled={pending} onClick={() => offer(true)}>
              <T>Start a new chat</T>
            </Button>
          ) : null}
        </>
      ) : provider ? (
        <>
          <RadioGroup
            aria-label={gt`Provider`}
            value={provider.id}
            onValueChange={(next) => {
              setProviderId(next as string);
              setModelSlug(null);
            }}
            disabled={pending}
          >
            {ordered.map((entry) => (
              <label
                key={entry.id}
                className="flex min-w-0 cursor-pointer items-center gap-3 text-sm pointer-coarse:min-h-11"
              >
                <Radio value={entry.id} />
                <span className="min-w-0 flex-1 wrap-anywhere font-medium">{entry.name}</span>
                {entry.enforcesLimits ? null : (
                  <span className="shrink-0 text-xs text-muted-foreground">
                    <T>Limits not enforced</T>
                  </span>
                )}
              </label>
            ))}
          </RadioGroup>
          {model ? (
            <Select value={model.slug} onValueChange={setModelSlug} disabled={pending}>
              <SelectTrigger aria-label={gt`Model`}>
                <SelectValue>{model.name}</SelectValue>
              </SelectTrigger>
              <SelectPopup alignItemWithTrigger={false}>
                {provider.models.map((entry) => (
                  <SelectItem
                    key={entry.slug}
                    value={entry.slug}
                    className="pointer-coarse:min-h-11"
                  >
                    {entry.name}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          ) : null}
          {alert}
          <Button
            disabled={pending || !model}
            onClick={() =>
              model && onCreate
                ? void send(() => onCreate({ providerInstanceId: provider.id, model: model.slug }))
                : undefined
            }
          >
            <T>Set up Chief</T>
          </Button>
        </>
      ) : (
        <Button render={<Link to="/settings/providers" />}>
          <T>Provider settings</T>
        </Button>
      )}
      {chats.length > 0 && !picking ? (
        <Button variant="ghost" disabled={pending} onClick={() => offer(false)}>
          <T>Use an existing chat</T>
        </Button>
      ) : null}
    </div>
  );
}
