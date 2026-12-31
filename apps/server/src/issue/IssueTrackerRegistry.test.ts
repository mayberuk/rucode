import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as FileSystem from "effect/FileSystem";
import { IssueTrackerKind } from "@t3tools/contracts/issue";
import * as FeatureFlags from "@t3tools/shared/FeatureFlags";
import * as HostProcess from "@t3tools/shared/HostProcess";

import * as ServerConfig from "../config.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as IssueTrackerRegistry from "./IssueTrackerRegistry.ts";

describe("IssueTrackerRegistry.notesDirectory", () => {
  it.effect("expands a notes folder under ~ to the server's home directory", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const settings = yield* ServerSettings.ServerSettingsService;
      const folder = IssueTrackerRegistry.notesDirectory(settings, "/state", path);

      yield* settings.updateSettings({ notesDirectory: "~/Notes" });
      expect(yield* folder).toBe(path.join("/home/someone", "Notes"));
      yield* settings.updateSettings({ notesDirectory: "~" });
      expect(yield* folder).toBe("/home/someone");
      yield* settings.updateSettings({ notesDirectory: "/srv/notes" });
      expect(yield* folder).toBe("/srv/notes");
      yield* settings.updateSettings({ notesDirectory: null });
      expect(yield* folder).toBe(path.join("/state", "notes"));
    }).pipe(
      Effect.provideService(HostProcess.HomeDirectory, "/home/someone"),
      Effect.provide(Layer.merge(ServerSettings.layerTest(), NodeServices.layer)),
    ),
  );
});

describe("IssueTrackerRegistry.notes", () => {
  const draft = {
    said: "Fix the login",
    source: null,
    repository: null,
    filling: false,
    flag: false,
    attachments: [],
  };

  it.effect("serves the same notes as tickets and through the notes tracker", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const settings = yield* ServerSettings.ServerSettingsService;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-registry-notes-" });
      yield* settings.updateSettings({ notesDirectory: directory });
      const registry = yield* IssueTrackerRegistry.IssueTrackerRegistry;
      const { key } = yield* registry.notes.add(draft);
      const tracker = yield* registry.get(IssueTrackerKind.make("notes"));
      const target = { cwd: "/ignored", host: "notes", scope: "notes", key };
      yield* tracker!.setState!({ ...target, state: "Done" });
      expect(yield* registry.notes.get(key)).toMatchObject({
        said: "Fix the login",
        status: "closed",
      });
      expect(yield* fs.readDirectory(directory)).toEqual([`${key}.md`]);
    }).pipe(
      Effect.provide(
        IssueTrackerRegistry.layer.pipe(
          Layer.provideMerge(
            Layer.mergeAll(
              GitVcsDriver.layer,
              ServerSecretStore.layer,
              VcsDriverRegistry.layer,
              ServerSettings.layerTest(),
              FeatureFlags.layerTest(),
              FetchHttpClient.layer,
            ),
          ),
          Layer.provideMerge(VcsProcess.layer),
          Layer.provideMerge(ServerConfig.layerTest("/ignored", { prefix: "t3-registry-" })),
          Layer.provideMerge(NodeCrypto.layer),
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    ),
  );

  it.effect("fails every notes call on a registry built without notes", () =>
    Effect.gen(function* () {
      const { notes } = IssueTrackerRegistry.fromTrackers([]);
      const refused = yield* Effect.all([
        Effect.flip(notes.list),
        Effect.flip(notes.get("a")),
        Effect.flip(notes.add(draft)),
        Effect.flip(notes.update("a", () => ({ skips: 1 }))),
        Effect.flip(notes.join("a", "b")),
      ]);
      expect(refused.map((error) => error.reason)).toEqual([
        "failed",
        "failed",
        "failed",
        "failed",
        "failed",
      ]);
    }),
  );
});
