import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { PluginCard, PluginCardKind } from "@t3tools/contracts/pluginCards";
import type { ComponentType } from "react";

export type PluginCardRendererProps<K extends PluginCardKind> = {
  readonly card: Extract<PluginCard, { kind: K }>;
  readonly environmentId: EnvironmentId;
  readonly threadRef: ScopedThreadRef;
  readonly createdAt?: string;
};

export type PluginCardRendererMap = {
  readonly [K in PluginCardKind]?: ComponentType<PluginCardRendererProps<K>>;
};
