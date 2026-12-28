import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { isAtomCommandOutcomeUnknown, runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { ChiefSnapshot, DesktopNoticeEvent, EnvironmentId } from "@t3tools/contracts";
import { useLocation, useNavigate } from "@tanstack/react-router";
import { msg, useMessages } from "gt-react";
import { useContext, useEffect, useLayoutEffect, useState } from "react";

import { useNowMinute } from "../../hooks/useNowMinute";
import { useThreadRouteRef } from "../../hooks/useThreadRouteTarget";
import type { MessageResolver } from "../../i18n/messages";
import { compressImageForStash } from "../../lib/imageCompression";
import {
  answerChiefCard,
  answerChiefReady,
  chiefSnapshotAtomFamily,
  sendChiefDraft,
} from "../../rpc/chief";
import { useEnvironmentQuery } from "../../state/query";
import { questionInboxEnvironment } from "../../state/questionInbox";
import { primaryServerSettingsAtom, serverEnvironment } from "../../state/server";
import { chiefRoutingAtom } from "../../threadNotifications";
import { useCoordinatorThreadIds } from "../coordinator/useCoordinator";
import { useQuestionInbox, type InboxReadyItem } from "../needsYou/useQuestionInbox";
import {
  noticeChanges,
  noticeResponse,
  openNotices,
  quietNow,
  type Notice,
  type Response,
} from "./chiefNotifications.logic";
import { useChief } from "./useChief";

export function ChiefNotifications() {
  const state = useChief();
  const { view } = useQuestionInbox();
  const coordinators = useCoordinatorThreadIds();
  const registry = useContext(RegistryContext);
  const chief = state.status === "ready" && state.chief?.profile.on ? state.chief : null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the thread notifier runs outside React and must see handoffs before delivery
  useLayoutEffect(() => {
    registry.set(chiefRoutingAtom, { chief, coordinators, questions: view.withChief ?? [] });
  }, [registry, chief, coordinators, view.withChief]);

  if (!chief || chief.profile.notify === "never" || state.status !== "ready" || !state.snapshot)
    return null;
  return (
    <ChiefDelivery
      key={chief.environmentId}
      environmentId={chief.environmentId}
      snapshot={state.snapshot}
      ready={view.ready}
      connected={chief.connected}
    />
  );
}

function ChiefDelivery({
  environmentId,
  snapshot,
  ready,
  connected,
}: {
  environmentId: EnvironmentId;
  snapshot: ChiefSnapshot;
  ready: readonly InboxReadyItem[];
  connected: boolean;
}) {
  const m = useMessages();
  const registry = useContext(RegistryContext);
  const settings = useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    (config) => config?.settings,
  );
  const profiles = useAtomValue(primaryServerSettingsAtom, (current) => current.sidebarProfiles);
  const schedule = useEnvironmentQuery(
    settings?.phoneQuietHoursEnabled
      ? serverEnvironment.scheduledTasksLive({ environmentId, input: {} })
      : null,
    m,
  );
  const minute = useNowMinute();
  const route = useThreadRouteRef();
  const onPage = useLocation({ select: (location) => location.pathname === "/chief" });
  const navigate = useNavigate();
  const canAnswer = useAtomValue(answerChiefCard.permissionAtom(environmentId));
  const notices = openNotices({
    cards: snapshot.cards,
    ready,
    notify: snapshot.profile?.notify ?? "never",
    m,
    workspace: (id) => profiles.find((profile) => profile.id === id)?.name ?? id,
  });
  const send = async (response: Response) => {
    const options = { reportFailure: false };
    const result =
      response.kind === "ready"
        ? await runAtomCommand(
            registry,
            answerChiefReady,
            { environmentId: response.environmentId, input: response.input },
            options,
          )
        : response.kind === "draft"
          ? await runAtomCommand(
              registry,
              sendChiefDraft,
              { environmentId, input: response.input },
              options,
            )
          : await runAtomCommand(
              registry,
              answerChiefCard,
              { environmentId, input: response.input },
              options,
            );
    if (result._tag === "Success") return "sent" as const;
    return isAtomCommandOutcomeUnknown(result) ? ("unknown" as const) : ("failed" as const);
  };
  const refresh = (response: Response) => {
    if (response.kind === "ready") {
      registry.refresh(
        questionInboxEnvironment.stateAtomFamily({
          environmentId: response.environmentId,
          input: {},
        }),
      );
    } else {
      registry.refresh(chiefSnapshotAtomFamily({ environmentId, input: {} }));
    }
  };
  return (
    <NoticeHost
      refresh={refresh}
      notices={notices}
      m={m}
      send={send}
      snapshot={snapshot}
      connected={connected}
      canAnswer={canAnswer}
      open={() => void navigate({ to: "/chief" })}
      viewing={
        onPage ||
        (route?.environmentId === environmentId && route.threadId === snapshot.chiefThreadId)
      }
      quiet={
        !settings ||
        (settings.phoneQuietHoursEnabled && schedule.isPending && !schedule.data) ||
        quietNow(settings, new Date(`${minute}:00Z`), schedule.data?.timeZone)
      }
    />
  );
}

interface Delivery {
  notices: ReadonlyMap<string, Notice>;
  snapshot: ChiefSnapshot;
  connected: boolean;
  quiet: boolean;
  viewing: boolean;
  canAnswer: boolean;
  m: MessageResolver;
  open: () => void;
  refresh: (response: Response) => void;
  send: (response: Response) => Promise<"sent" | "failed" | "unknown">;
}

export function NoticeHost(props: Delivery) {
  const [host] = useState(createHost);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- updates the system notices without releasing the page's lock
  useLayoutEffect(() => host.update(props), [host, props]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- owns the Web Lock and native event listeners for the host's lifetime
  useEffect(() => host.start(), [host]);
  return null;
}

async function pictureData(picture: string) {
  if (/^data:image\/(png|jpeg);base64,[a-z0-9+/]+=*$/i.test(picture)) return picture;
  const url = new URL(picture, location.href);
  if (url.origin !== location.origin) return;
  const result = await fetch(url, { mode: "same-origin" });
  if (!result.ok) return;
  const blob = await result.blob();
  if (!["image/png", "image/jpeg"].includes(blob.type)) return;
  // The desktop bridge limits the encoded icon, including its data URL prefix, to 1 MiB.
  const encoded = await compressImageForStash(
    new File([blob], "preview", { type: blob.type }),
    1_048_576,
  );
  return encoded.ok ? encoded.image.dataUrl : undefined;
}

interface Attempt {
  response: Response;
  status: "sending" | "sent" | "failed" | "unknown";
  snapshot: ChiefSnapshot;
  source: Notice;
}

function createHost() {
  const showing = new Map<string, Notice>();
  const browser = new Map<string, Notification>();
  const attempts = new Map<string, Attempt>();
  let current: Delivery;
  let owner = false;
  let viewing = false;
  let otherViewing = false;
  let channel: BroadcastChannel | undefined;
  const broadcast = (message: boolean | "query") => {
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- BroadcastChannel is already scoped to the origin
    channel?.postMessage(message);
  };
  const remove = (id: string) => {
    showing.delete(id);
    browser.get(id)?.close();
    browser.delete(id);
    void window.desktopBridge?.removeNotice?.(id).catch(() => undefined);
  };
  const show = async (notice: Notice) => {
    const { input, picture } = notice;
    const { id } = input;
    showing.set(id, notice);
    const bridge = window.desktopBridge;
    if (bridge?.showNotice) {
      const imageDataUrl = picture ? await pictureData(picture).catch(() => undefined) : undefined;
      if (showing.get(id) !== notice) return;
      const shown = await bridge
        .showNotice(imageDataUrl ? { ...input, imageDataUrl } : input)
        .catch(() => false);
      if (!shown && showing.get(id) === notice) showing.delete(id);
      return;
    }
    if (typeof Notification === "undefined" || Notification.permission !== "granted") {
      showing.delete(id);
      return;
    }
    try {
      browser.get(id)?.close();
      const banner = new Notification(input.title, {
        tag: id,
        body: input.body,
        ...(picture ? { icon: picture } : {}),
      });
      browser.set(id, banner);
      banner.addEventListener("click", () => {
        banner.close();
        window.focus();
        current.open();
      });
    } catch {
      showing.delete(id);
    }
  };
  const sync = () => {
    if (!owner) return;
    const { notices, snapshot, connected, quiet, m, canAnswer } = current;
    const wanted = new Map<string, Notice>();
    for (const id of attempts.keys()) if (!notices.has(id)) attempts.delete(id);
    for (const [id, notice] of notices) {
      let attempt = attempts.get(id);
      if (
        attempt &&
        "card" in notice &&
        "card" in attempt.source &&
        (attempt.source.card.askedAt !== notice.card.askedAt ||
          attempt.source.card.text !== notice.card.text ||
          attempt.source.card.irreversible !== notice.card.irreversible ||
          JSON.stringify(attempt.source.card.options) !== JSON.stringify(notice.card.options) ||
          JSON.stringify(attempt.source.card.draft) !== JSON.stringify(notice.card.draft))
      ) {
        attempts.delete(id);
        attempt = undefined;
      }
      if (
        attempt?.status === "unknown" &&
        connected &&
        ("ready" in notice
          ? "ready" in attempt.source && notice.ready !== attempt.source.ready
          : snapshot !== attempt.snapshot)
      ) {
        attempt.status = "failed";
      }
      if (viewing || otherViewing || quiet || (attempt && attempt.status !== "failed")) continue;
      if (!connected && !showing.has(id)) continue;
      const { replyPlaceholder: _, ...input } = notice.input;
      if (!canAnswer) wanted.set(id, { ...notice, input: { ...input, actions: [] } });
      else if (attempt)
        wanted.set(id, {
          ...notice,
          input: {
            ...input,
            subtitle: m(msg("Not sent")),
            actions: [{ key: "retry", label: m(msg("Try again")) }],
          },
        });
      else wanted.set(id, notice);
    }
    const { show: added, update, remove: closed } = noticeChanges(showing, wanted);
    for (const id of closed) remove(id);
    for (const notice of [...added, ...update]) void show(notice);
  };
  const receive = async (event: DesktopNoticeEvent) => {
    const { id } = event;
    const notice = current.notices.get(id);
    if (!owner || !notice || !showing.has(id)) return;
    const retry = attempts.get(id);
    const response = retry
      ? event.kind === "action" && event.key === "retry"
        ? retry.response
        : null
      : noticeResponse(notice, event);
    if (!response || !current.canAnswer) {
      if (event.kind === "open" || (event.kind === "action" && event.key === "open")) {
        void window.desktopBridge?.revealWindow().catch(() => undefined);
        current.open();
      }
      return;
    }
    const attempt: Attempt = {
      response,
      status: "sending",
      snapshot: current.snapshot,
      source: notice,
    };
    attempts.set(id, attempt);
    sync();
    attempt.status = await current.send(response);
    if (attempts.get(id) !== attempt || !owner) return;
    if (attempt.status === "unknown") {
      attempt.snapshot = current.snapshot;
      attempt.source = current.notices.get(id) ?? notice;
      current.refresh(response);
    }
    sync();
  };
  const focus = () => {
    const looking =
      current.viewing && document.visibilityState === "visible" && document.hasFocus();
    if (viewing !== looking) {
      viewing = looking;
      broadcast(looking);
    }
    sync();
  };

  return {
    update(next: Delivery) {
      current = next;
      focus();
    },
    start() {
      const bridge = window.desktopBridge;
      const unsubscribe = bridge?.onNoticeEvent?.((event) => void receive(event));
      void bridge?.keepOpenForNotices?.(true).catch(() => undefined);
      const stop = new AbortController();
      const { signal } = stop;
      document.addEventListener("visibilitychange", focus, { signal });
      window.addEventListener("focus", focus, { signal });
      window.addEventListener("blur", focus, { signal });
      if (typeof BroadcastChannel !== "undefined") {
        channel = new BroadcastChannel("chief-viewing");
        channel.onmessage = ({ data }) => {
          if (data === "query") {
            if (viewing) broadcast(true);
          } else {
            otherViewing = data === true;
            sync();
          }
        };
        if (viewing) broadcast(true);
        broadcast("query");
      }
      const lead = () => {
        owner = true;
        sync();
        return new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve()));
      };
      if (navigator.locks)
        void navigator.locks
          .request("chief-notifications", { signal }, lead)
          .catch(() => undefined);
      else void lead();
      return () => {
        owner = false;
        if (viewing) broadcast(false);
        channel?.close();
        channel = undefined;
        stop.abort();
        unsubscribe?.();
        for (const id of showing.keys()) remove(id);
        void bridge?.keepOpenForNotices?.(false).catch(() => undefined);
      };
    },
  };
}
