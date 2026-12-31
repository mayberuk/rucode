import type { ServerSettings } from "@t3tools/contracts/settings";
import { registerThreadLinkAddresses } from "@t3tools/shared/threadLinks";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import { ServerSettingsService } from "../serverSettings.ts";

/** People paste copied links to agents and notes, so links on this server's link address must read as threads. */
export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const settings = yield* ServerSettingsService;
    const register = ({ linkAddress }: ServerSettings) =>
      Effect.sync(() => registerThreadLinkAddresses([linkAddress]));
    yield* settings.streamChanges.pipe(
      Stream.runForEach(register),
      Effect.forkScoped({ startImmediately: true }),
    );
    yield* settings.getSettings.pipe(
      Effect.flatMap(register),
      Effect.catch((cause) => Effect.logWarning("Could not read the link address", { cause })),
    );
  }),
);
