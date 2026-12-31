import type { PendingInboxAnswer, PendingInboxItem } from "@t3tools/contracts/pendingRequestInbox";
import { T, Var } from "gt-react";
import { InboxIcon, KeyRoundIcon, ShieldOffIcon, WifiOffIcon } from "lucide-react";
import {
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useReducer,
  useRef,
  useState,
  type ReactNode,
} from "react";

import { APP_BASE_NAME } from "~/branding";
import { refreshTheme, syncBrowserChromeTheme } from "~/hooks/useTheme";
import { applyThemePalette } from "~/themePalette";
import { Empty, EmptyHeader, EmptyMedia, EmptyTitle } from "../ui/empty";
import { PendingPanelCard } from "./PendingPanelCard";
import {
  initialPanelState,
  panelItemKey,
  panelReducer,
  parsePanelParams,
  visibleItems,
  type PanelLook,
} from "./pendingPanel.logic";
import { answerPendingRequest, listPendingRequests } from "./pendingPanelClient";

const POLL_INTERVAL_MS = 5_000;
const PANEL_THEME_ID = "ember";
const DARK_SCHEME_QUERY = "(prefers-color-scheme: dark)";

function readPanelParams() {
  return parsePanelParams(new URL(window.location.href));
}

// The look belongs to this page only: setTheme would save it as the theme of every RuCode page
// on this origin. index.html paints the same look before the bundle loads.
function usePanelLook(look: PanelLook) {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- paints the document's theme before the first frame and follows the system scheme for the system look
  useLayoutEffect(() => {
    const media = window.matchMedia(DARK_SCHEME_QUERY);
    const paint = () => {
      const appearance = look === "dusk" || (look === "system" && media.matches) ? "dark" : "light";
      applyThemePalette(PANEL_THEME_ID, appearance);
      document.documentElement.classList.toggle("dark", appearance === "dark");
      syncBrowserChromeTheme();
    };
    paint();
    if (look === "system") media.addEventListener("change", paint);
    return () => {
      media.removeEventListener("change", paint);
      refreshTheme();
    };
  }, [look]);
}

export function PendingPanelPage() {
  const [params] = useState(readPanelParams);
  usePanelLook(params.look);
  const [state, dispatch] = useReducer(panelReducer, initialPanelState);
  const startedLists = useRef(0);
  const { token } = params;

  const refresh = async (checking: PendingInboxItem | null) => {
    if (token === null) return;
    startedLists.current += 1;
    const list = startedLists.current;
    const result = await listPendingRequests(token);
    dispatch({ type: "listed", list, result, checking, at: Date.now() });
  };

  const poll = useEffectEvent(() => {
    void refresh(null);
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- polls the pending-requests endpoint while the page is visible
  useEffect(() => {
    if (token === null) return;
    poll();
    const pollIfVisible = () => {
      if (document.visibilityState === "visible") poll();
    };
    const interval = window.setInterval(pollIfVisible, POLL_INTERVAL_MS);
    document.addEventListener("visibilitychange", pollIfVisible);
    return () => {
      window.clearInterval(interval);
      document.removeEventListener("visibilitychange", pollIfVisible);
    };
  }, [token]);

  const submit = async (item: PendingInboxItem, answer: PendingInboxAnswer) => {
    if (token === null) return;
    dispatch({
      type: "sending",
      key: panelItemKey(item),
      decision: answer.type === "decision" ? answer.decision : null,
    });
    const outcome = await answerPendingRequest(token, item, answer);
    if (outcome === "unknown") {
      await refresh(item);
      return;
    }
    dispatch({
      type: "outcome",
      item,
      outcome,
      lastStartedList: startedLists.current,
      at: Date.now(),
    });
    if (outcome === "notAnswerable" || outcome === "revoked") await refresh(null);
  };

  const items = visibleItems(state);
  let content: ReactNode;
  if (token === null) {
    content = (
      <PanelMessage icon={<KeyRoundIcon />}>
        <T>Panel not set up</T>
      </PanelMessage>
    );
  } else if (state.view === "loading") {
    content = (
      <PanelMessage>
        <T>Loading…</T>
      </PanelMessage>
    );
  } else if (state.view === "revoked") {
    content = (
      <PanelMessage icon={<ShieldOffIcon />}>
        <T>Panel access revoked</T>
      </PanelMessage>
    );
  } else if (state.view === "unreachable") {
    content = (
      <PanelMessage icon={<WifiOffIcon />}>
        <T>
          Can't reach <Var>{APP_BASE_NAME}</Var>
        </T>
      </PanelMessage>
    );
  } else if (items.length === 0) {
    content = (
      <PanelMessage icon={<InboxIcon />}>
        <T>Nothing waiting</T>
      </PanelMessage>
    );
  } else {
    content = (
      <div className="flex flex-col divide-y divide-border">
        {items.map((item) => {
          const key = panelItemKey(item);
          return (
            <PendingPanelCard
              key={key}
              item={item}
              card={state.cards[key]}
              onSubmit={(target, answer) => void submit(target, answer)}
            />
          );
        })}
      </div>
    );
  }

  return (
    <div className="h-full overflow-y-auto bg-background text-foreground">
      <main className="flex w-full flex-col px-5" style={{ zoom: params.scale }}>
        {content}
      </main>
    </div>
  );
}

function PanelMessage({ icon, children }: { icon?: ReactNode; children: ReactNode }) {
  return (
    <Empty size="compact">
      <EmptyHeader>
        {icon ? <EmptyMedia variant="icon">{icon}</EmptyMedia> : null}
        <EmptyTitle>{children}</EmptyTitle>
      </EmptyHeader>
    </Empty>
  );
}
