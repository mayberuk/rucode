import { createFileRoute } from "@tanstack/react-router";
import { T } from "gt-react";

function CoordinatorsSettings() {
  return (
    <h2 className="text-sm font-medium">
      <T>Coordinators</T>
    </h2>
  );
}
export const Route = createFileRoute("/_chat/settings/coordinators")({
  component: CoordinatorsSettings,
});
