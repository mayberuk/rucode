import { assert, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

class Visits extends Context.Service<Visits, { count: number }>()(
  "t3/testUtils/layerPerTest.test/Visits",
) {}

const firstVisit = Effect.gen(function* () {
  const visits = yield* Visits;
  assert.strictEqual(++visits.count, 1);
});

// In either order, the second test sees the first one's visit if the block shares its layer.
it.layer(Layer.sync(Visits, () => ({ count: 0 })))("server test layers", (it) => {
  it.effect("are built for one test", () => firstVisit);
  it.effect("are built again for the next", () => firstVisit);
});
