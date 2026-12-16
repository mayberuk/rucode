import { createFileRoute, retainSearchParams } from "@tanstack/react-router";
import { CoordinatorsSettings } from "../components/settings/CoordinatorsSettings";

export const Route = createFileRoute("/_chat/settings/coordinators")({
  validateSearch: (raw: Record<string, unknown>): { readonly environment?: string } =>
    typeof raw.environment === "string" ? { environment: raw.environment } : {},
  // Clearing a section hash navigates without search, which would drop the chosen server.
  search: { middlewares: [retainSearchParams(["environment"])] },
  component: CoordinatorsSettings,
});
