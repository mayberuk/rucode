import { createFileRoute } from "@tanstack/react-router";

import { CoordinatorBoard } from "../components/coordinator/CoordinatorBoard";
import { coordinatorBoardSearchFromUrl } from "../components/coordinator/coordinatorBoard.logic";

function CoordinatorBoardRoute() {
  const { environment } = Route.useSearch();
  return <CoordinatorBoard searchEnvironment={environment} />;
}

export const Route = createFileRoute("/_chat/coordinator/board")({
  validateSearch: coordinatorBoardSearchFromUrl,
  component: CoordinatorBoardRoute,
});
