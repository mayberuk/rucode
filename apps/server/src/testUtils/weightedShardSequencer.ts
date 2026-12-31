// oxlint-disable effecttsgo/node-builtin-import -- vitest loads this sequencer from the config,
// outside any Effect runtime, and only needs path.relative.
import * as NodePath from "node:path";

import { BaseSequencer, type TestSpecification } from "vite-plus/test/node";

import shardWeights from "./shardWeights.json" with { type: "json" };
import { splitByWeight, UNRECORDED_FILE_SECONDS } from "./weightedShards.ts";

const recordedSeconds: Readonly<Record<string, number>> = shardWeights;

// Include import time (~1/3 of CI shards) in weights; derive identical splits so each file runs once.
export class WeightedShardSequencer extends BaseSequencer {
  override async shard(files: TestSpecification[]) {
    const { index, count } = this.ctx.config.shard ?? { index: 1, count: 1 };
    const specs = new Map(
      files.map((spec) => [
        NodePath.relative(this.ctx.config.root, spec.moduleId).replaceAll("\\", "/"),
        spec,
      ]),
    );
    const parts = splitByWeight(
      [...specs.keys()].map((key) => ({
        key,
        seconds: recordedSeconds[key] ?? UNRECORDED_FILE_SECONDS,
      })),
      count,
    );
    return parts[index - 1]!.keys.map((key) => specs.get(key)!);
  }
}
