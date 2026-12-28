import { useAtomValue } from "@effect/atom-react";
import { settlePromise, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useEffect, useState } from "react";

import { pushAvailability, subscribeToPush } from "../../chiefPush";
import { browserClientOs } from "../../connection/clientMetadata";
import { getChiefPushKey, subscribeChiefPush, unsubscribeChiefPush } from "../../rpc/chief";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";

export function IphoneSteps({ environmentId }: { environmentId: EnvironmentId }) {
  const canSubscribe = useAtomValue(subscribeChiefPush.permissionAtom(environmentId));
  const getKey = useAtomCommand(getChiefPushKey, { reportFailure: false });
  const subscribe = useAtomCommand(subscribeChiefPush, { reportFailure: false });
  const unsubscribe = useAtomCommand(unsubscribeChiefPush, { reportFailure: false });
  return (
    <PhoneSetup
      key={environmentId}
      disabled={!canSubscribe}
      connect={() =>
        subscribeToPush({
          fetchKey: async () => {
            const result = await getKey({ environmentId, input: {} });
            if (result._tag === "Failure") throw squashAtomCommandFailure(result);
            return result.value.publicKey;
          },
          save: async (input) => {
            const result = await subscribe({ environmentId, input });
            if (result._tag === "Failure") throw squashAtomCommandFailure(result);
          },
        })
      }
      disconnect={async (endpoint) => {
        const result = await unsubscribe({ environmentId, input: { endpoint } });
        if (result._tag === "Failure") throw squashAtomCommandFailure(result);
      }}
    />
  );
}

function phoneState() {
  if (browserClientOs(navigator) !== "iOS") return "waiting";
  const availability = pushAvailability();
  if (availability !== "available") return availability;
  return Notification.permission === "denied" ? "denied" : "available";
}

type PhoneState = ReturnType<typeof phoneState> | "subscribed" | "checking";

export function PhoneSetup({
  connect,
  disconnect,
  disabled,
}: {
  connect: () => ReturnType<typeof subscribeToPush>;
  disconnect: (endpoint: string) => Promise<void>;
  disabled: boolean;
}) {
  const gt = useGT();
  const [state, setState] = useState<PhoneState>(() => {
    const initial = phoneState();
    return initial === "available" && Notification.permission === "granted" ? "checking" : initial;
  });
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState("");
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- returning from system settings may change permission or remove the subscription
  useEffect(() => {
    if (busy) return;
    let active = true;
    const refresh = async () => {
      const next = phoneState();
      if (
        next === "available" &&
        Notification.permission === "granted" &&
        (state === "checking" || state === "subscribed")
      ) {
        const existing = await navigator.serviceWorker
          .getRegistration()
          .then((worker) => worker?.pushManager.getSubscription())
          .catch(() => null);
        if (existing && active) {
          setState("subscribed");
          return;
        }
      }
      if (active) setState(next);
    };
    if (state === "checking") void refresh();
    window.addEventListener("focus", refresh);
    return () => {
      active = false;
      window.removeEventListener("focus", refresh);
    };
  }, [busy, state]);

  const run = async (action: "allow" | "test" | "off") => {
    setBusy(true);
    setFeedback("");
    const result = await settlePromise(async () => {
      if (action === "allow") return connect();
      const worker = await navigator.serviceWorker.getRegistration();
      if (!worker) throw new Error("Missing service worker");
      if (action === "test") {
        await worker.showNotification(gt`Chief`, {
          body: gt`Notifications are working.`,
          data: { path: "/chief" },
        });
        return "subscribed" as const;
      }
      const subscription = await worker.pushManager.getSubscription();
      if (subscription) {
        await disconnect(subscription.endpoint);
        await subscription.unsubscribe();
      }
      return "available" as const;
    });
    setBusy(false);
    if (result._tag === "Failure") {
      setFeedback(
        action === "test"
          ? gt`Couldn’t send the test. Try again.`
          : gt`Couldn’t save notifications. Try again.`,
      );
      return;
    }
    setState(result.value);
    if (action === "test") setFeedback(gt`Test sent`);
  };
  const step = state === "waiting" ? 1 : state === "not-installed" ? 2 : 3;
  const steps = [
    gt`Open RuCode in Safari`,
    gt`Tap Share, then Add to Home Screen`,
    gt`Open RuCode from the Home Screen and allow notifications`,
  ];
  const done = state === "subscribed";
  return (
    <div className="flex flex-col gap-2 py-2">
      <ol className="list-decimal space-y-1.5 ps-5 text-sm">
        {steps.map((label, i) => (
          <li key={label} aria-current={!done && step === i + 1 ? "step" : undefined}>
            <div className="flex items-baseline justify-between gap-3">
              <span>{label}</span>
              <span className="shrink-0 text-xs text-muted-foreground">
                {done || i + 1 < step
                  ? gt`Done`
                  : i + 1 > step
                    ? gt`Waiting`
                    : state === "denied"
                      ? gt`Blocked`
                      : state === "unsupported"
                        ? gt`Unsupported`
                        : busy || state === "checking"
                          ? gt`Connecting…`
                          : gt`Next`}
              </span>
            </div>
          </li>
        ))}
      </ol>
      {state === "available" ? (
        <div>
          <Button
            disabled={busy || disabled}
            onClick={() => void run("allow")}
          >{gt`Allow notifications`}</Button>
        </div>
      ) : null}
      {done ? (
        <div className="flex flex-wrap gap-2">
          <Button
            variant="secondary"
            disabled={busy}
            onClick={() => void run("test")}
          >{gt`Send a test`}</Button>
          <Button
            variant="ghost"
            disabled={busy || disabled}
            onClick={() => void run("off")}
          >{gt`Turn off`}</Button>
        </div>
      ) : null}
      <p role="status" className="text-xs text-muted-foreground empty:hidden">
        {state === "denied"
          ? gt`In Settings, open Notifications, then RuCode and turn on Allow Notifications.`
          : state === "unsupported"
            ? gt`This device doesn’t support notifications from web apps.`
            : feedback}
      </p>
    </div>
  );
}
