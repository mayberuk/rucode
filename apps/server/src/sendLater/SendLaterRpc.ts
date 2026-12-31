import { WS_METHODS } from "@t3tools/contracts/rpc";

import type * as SendLater from "./SendLaterService.ts";

export const makeHandlers = (service: SendLater.SendLaterService["Service"]) => ({
  [WS_METHODS.sendLaterSubscribe]: service.subscribe,
  [WS_METHODS.sendLaterSchedule]: service.schedule,
  [WS_METHODS.sendLaterUpdate]: service.update,
  [WS_METHODS.sendLaterSendNow]: service.sendNow,
  [WS_METHODS.sendLaterCancel]: service.cancel,
});
