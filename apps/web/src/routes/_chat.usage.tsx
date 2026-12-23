import { createFileRoute } from "@tanstack/react-router";

import { UsagePage } from "../components/usage/UsagePage";
import { usageSearchFromUrl } from "../components/usage/usageSearch";

export const Route = createFileRoute("/_chat/usage")({
  validateSearch: usageSearchFromUrl,
  component: UsagePage,
});
