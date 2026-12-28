import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import { ChiefCards, notAvailable } from "./services.ts";

export const unavailable = ChiefCards.of({
  ask: notAvailable,
  confirm: notAvailable,
  withdraw: notAvailable,
  answer: notAvailable,
  changeAnswer: notAvailable,
  later: notAvailable,
  bringBack: notAvailable,
  acceptAlways: notAvailable,
  answerReady: notAvailable,
  draft: notAvailable,
  sendDraft: notAvailable,
  readyToTry: notAvailable,
  answerCoordinator: notAvailable,
  receiveQuestion: notAvailable,
  receiveAnswer: notAvailable,
  open: Effect.succeed([]),
  changes: Stream.empty,
});

export const layer = Layer.succeed(ChiefCards, unavailable);
