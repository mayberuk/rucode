import type { AccountPoolWords } from "@t3tools/client-runtime/state/accountPoolText";
import { useMessages } from "gt-react";

import { formatAccountTime } from "../timestampFormat";
import { useClientSettings, usePrimarySettings } from "./useSettings";

export function useAccountPoolWords(nowMs?: number) {
  const resolve = useMessages();
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const showUsed = useClientSettings((settings) => settings.usageLimitsShowUsed);
  return {
    time: (at) => formatAccountTime(at, timestampFormat, nowMs),
    showUsed,
    resolve,
  } satisfies AccountPoolWords;
}
