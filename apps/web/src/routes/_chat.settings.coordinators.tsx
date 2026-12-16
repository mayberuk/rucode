import { createFileRoute } from "@tanstack/react-router";
import { CoordinatorsSettings } from "../components/settings/CoordinatorsSettings";

export const Route = createFileRoute("/_chat/settings/coordinators")({
  component: CoordinatorsSettings,
});
