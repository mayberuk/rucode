import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { createFileRoute } from "@tanstack/react-router";
import { CoordinatorPanel } from "../components/coordinator/CoordinatorPanel";
import { SidebarInset } from "../components/ui/sidebar";

function CoordinatorRoute() {
  const { environmentId } = Route.useParams();
  return (
    <SidebarInset className="h-dvh">
      <CoordinatorPanel environmentId={EnvironmentId.make(environmentId)} />
    </SidebarInset>
  );
}

export const Route = createFileRoute("/_chat/coordinator/$environmentId")({
  component: CoordinatorRoute,
});
