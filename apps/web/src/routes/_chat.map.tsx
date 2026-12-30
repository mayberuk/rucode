import { createFileRoute } from "@tanstack/react-router";

import { LiveMapPage } from "../components/liveMap/LiveMapPage";

function MapRoute() {
  const { show } = Route.useSearch();
  const navigate = Route.useNavigate();
  return (
    <LiveMapPage
      needsYou={show === "needs-you"}
      onNeedsYouChange={(needsYou) =>
        void navigate({ search: needsYou ? { show: "needs-you" } : {}, replace: true })
      }
    />
  );
}

export const Route = createFileRoute("/_chat/map")({
  validateSearch: (search: Record<string, unknown>): { show?: "needs-you" } =>
    search.show === "needs-you" ? { show: "needs-you" } : {},
  component: MapRoute,
});
