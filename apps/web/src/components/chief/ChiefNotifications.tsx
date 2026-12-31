import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { isAtomCommandOutcomeUnknown, runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ChiefSnapshot } from "@t3tools/contracts/chief";
import type { DesktopNoticeEvent } from "@t3tools/contracts/ipc";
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
import { useEnvironments } from "../../state/environments";
import { useEnvironmentQuery } from "../../state/query";
import { questionInboxEnvironment } from "../../state/questionInbox";
import { primaryServerSettingsAtom, serverEnvironment } from "../../state/server";
import { useEnvironmentScopeDenied } from "../../state/session";
import { chiefRoutingAtom } from "../../threadNotifications";
import { useCoordinatorThreadIds } from "../coordinator/useCoordinator";
import { useQuestionInbox, type InboxReadyItem } from "../needsYou/useQuestionInbox";
import {
  noticeChanges,
  noticeResponse,
  noticeVersion,
  openNotices,
  quietNow,
  type Notice,
  type Response,
} from "./chiefNotifications.logic";
import { useChief } from "./useChief";

export function ChiefNotifications() {
  const state = useChief();
  const { view, readable } = useQuestionInbox();
  const { isReady, environments } = useEnvironments();
  const coordinators = useCoordinatorThreadIds();
  const registry = useContext(RegistryContext);
  const chief = state.status === "ready" && state.chief?.profile.on ? state.chief : null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the thread notifier runs outside React and must see handoffs before delivery
  useLayoutEffect(() => {
    registry.set(chiefRoutingAtom, { chief, coordinators, questions: view.withChief ?? [] });
  }, [registry, chief, coordinators, view.withChief]);

  if (!chief || chief.profile.notify === "never" || state.status !== "ready" || !state.snapshot)
    return null;
  if (!isReady) return null;
  const missing = environments.filter(
    ({ entry, environmentId }) => entry.enabled && !readable.includes(environmentId),
  );
  const connecting = missing.filter(({ connection }) =>
    ["available", "connecting"].includes(connection.phase),
  );
  return (
    <ChiefDelivery
      key={chief.environmentId}
      environmentId={chief.environmentId}
      snapshot={state.snapshot}
      ready={view.ready}
      loading={[...view.loading, ...connecting.map((machine) => machine.environmentId)]}
      unread={[...missing, ...view.problems].map((machine) => machine.environmentId)}
      connected={chief.connected}
    />
  );
}

function ChiefDelivery({
  environmentId,
  snapshot,
  ready,
  loading,
  unread,
  connected,
}: {
  environmentId: EnvironmentId;
  snapshot: ChiefSnapshot;
  ready: readonly InboxReadyItem[];
  loading: readonly EnvironmentId[];
  unread: readonly EnvironmentId[];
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
  const denied = useEnvironmentScopeDenied(environmentId, AuthOrchestrationOperateScope);
  const notices = openNotices({
    environmentId,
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
      loading={loading}
      unread={unread}
      connected={connected}
      canAnswer={canAnswer}
      open={() => void navigate({ to: "/chief" })}
      viewing={
        onPage ||
        (route?.environmentId === environmentId && route.threadId === snapshot.chiefThreadId)
      }
      quiet={
        !settings ||
        !(canAnswer || denied) ||
        (settings.phoneQuietHoursEnabled && schedule.isPending && !schedule.data)
          ? null
          : quietNow(settings, new Date(`${minute}:00Z`), schedule.data?.timeZone)
      }
    />
  );
}

interface Delivery {
  notices: ReadonlyMap<string, Notice>;
  snapshot: ChiefSnapshot;
  /** Machines whose ready work has not arrived yet. */
  loading: readonly EnvironmentId[];
  /** Machines whose ready work may be missing from `notices`. */
  unread: readonly EnvironmentId[];
  connected: boolean;
  /** Null until the quiet hours and the permission to answer are known. */
  quiet: boolean | null;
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
  /** Null when the tap no longer fits the question, so there is nothing to send again. */
  response: Response | null;
  status: "sending" | "sent" | "failed" | "unknown";
  snapshot: ChiefSnapshot;
  source: Notice;
  version: string;
  shown: boolean;
}

interface Announced {
  version: string;
  seen: boolean;
}

const ANNOUNCED_KEY = "t3code:chief-announced:v1";

function readAnnounced() {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(ANNOUNCED_KEY) ?? "{}");
    return new Map(Object.entries(saved as Record<string, Announced>));
  } catch {
    return new Map<string, Announced>();
  }
}

const isFrom = (id: string, machines: readonly EnvironmentId[]) =>
  machines.some((machine) => id.startsWith(`ready:${machine}:`));

function createHost() {
  let announced = new Map<string, Announced>();
  const waiting: DesktopNoticeEvent[] = [];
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
  const remember = (id: string, next: Announced | null) => {
    const known = announced.get(id);
    if (known?.version === next?.version && known?.seen === next?.seen) return;
    if (next) announced.set(id, next);
    else announced.delete(id);
    try {
      localStorage.setItem(ANNOUNCED_KEY, JSON.stringify(Object.fromEntries(announced)));
    } catch {
      // Storage can be full or blocked; a reload then announces open questions again.
    }
  };
  const notShown = (id: string) => {
    showing.delete(id);
    const attempt = attempts.get(id);
    if (attempt) attempt.shown = false;
    else remember(id, null);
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
      if (!shown && showing.get(id) === notice) notShown(id);
      return;
    }
    if (typeof Notification === "undefined" || Notification.permission !== "granted") {
      notShown(id);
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
      notShown(id);
    }
  };
  const sync = () => {
    const { notices, snapshot, connected, quiet, m, canAnswer, unread } = current;
    if (!owner || quiet === null) return;
    const wanted = new Map<string, Notice>();
    const gone = (id: string) => !notices.has(id) && !isFrom(id, unread);
    for (const id of attempts.keys()) if (gone(id)) attempts.delete(id);
    for (const id of announced.keys()) {
      if (!gone(id)) continue;
      remember(id, null);
      // A banner shown before a reload is in the system's list but not in `showing`.
      if (!showing.has(id)) remove(id);
    }
    for (const [id, notice] of notices) {
      const version = noticeVersion(notice);
      let attempt = attempts.get(id);
      if (attempt && attempt.version !== version) {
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
      if (viewing || otherViewing) {
        if (attempt?.shown) attempts.delete(id);
        if (!attempt || attempt.shown) remember(id, { version, seen: true });
        continue;
      }
      const known = announced.get(id);
      const seen = known?.version === version && known.seen;
      if (quiet) {
        if (attempt) attempt.shown = false;
        else if (!seen) remember(id, null);
        continue;
      }
      if (attempt ? attempt.status !== "failed" : seen) continue;
      if (!connected && !showing.has(id)) continue;
      const { replyPlaceholder: _, ...input } = notice.input;
      if (attempt)
        wanted.set(id, {
          ...notice,
          input: {
            ...input,
            subtitle: m(msg("Not sent")),
            actions: !attempt.response
              ? [{ key: "open", label: m(msg("Open")) }]
              : canAnswer
                ? [{ key: "retry", label: m(msg("Try again")) }]
                : [],
          },
        });
      else if (!canAnswer) wanted.set(id, { ...notice, input: { ...input, actions: [] } });
      else wanted.set(id, notice);
    }
    const { show: added, update, remove: closed } = noticeChanges(showing, wanted);
    for (const id of closed) if (notices.has(id) || gone(id)) remove(id);
    for (const notice of [...added, ...update]) {
      const { id } = notice.input;
      const attempt = attempts.get(id);
      const version = noticeVersion(notice);
      if (attempt ? attempt.shown : announced.get(id)?.version === version) {
        // `show` stops when its notice is replaced here, so keep the one it is loading.
        if (!showing.has(id)) showing.set(id, notice);
        continue;
      }
      if (attempt) attempt.shown = true;
      else remember(id, { version, seen: false });
      void show(notice);
    }
  };
  const openChief = () => {
    void window.desktopBridge?.revealWindow?.().catch(() => undefined);
    current.open();
  };
  const receive = async (event: DesktopNoticeEvent) => {
    if (event.kind === "open") return openChief();
    const { id } = event;
    const notice = current.notices.get(id);
    if (!owner || (!notice && isFrom(id, current.loading))) {
      waiting.push(event);
      return;
    }
    if (!notice) return openChief();
    const version = noticeVersion(notice);
    const previous = attempts.get(id);
    let response: Response | null = null;
    if (!previous) {
      if (announced.get(id)?.version === version) response = noticeResponse(notice, event);
    } else if (
      previous.status === "failed" &&
      previous.version === version &&
      event.kind === "action" &&
      event.key === "retry"
    ) {
      response = previous.response;
    }
    if (!response && event.kind === "action" && event.key === "open") return openChief();
    if (!response && previous) return;
    const attempt: Attempt = {
      response,
      status: response ? "sending" : "failed",
      snapshot: current.snapshot,
      source: notice,
      version,
      shown: false,
    };
    attempts.set(id, attempt);
    // Until the server has the answer, a reload must bring the question back.
    remember(id, null);
    sync();
    if (!response) return;
    attempt.status = await current.send(response);
    if (attempts.get(id) !== attempt || !owner) return;
    if (attempt.status === "sent" && current.notices.has(id)) {
      remember(id, { version, seen: true });
    }
    if (attempt.status === "unknown") {
      attempt.snapshot = current.snapshot;
      attempt.source = current.notices.get(id) ?? notice;
      current.refresh(response);
    }
    sync();
  };
  // Runs before `sync`, which can replace what the person was answering.
  const receiveWaiting = () => {
    if (owner) for (const event of waiting.splice(0)) void receive(event);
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
      receiveWaiting();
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
        announced = readAnnounced();
        receiveWaiting();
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
        for (const id of showing.keys()) {
          remove(id);
          remember(id, null);
        }
        void bridge?.keepOpenForNotices?.(false).catch(() => undefined);
      };
    },
  };
}
