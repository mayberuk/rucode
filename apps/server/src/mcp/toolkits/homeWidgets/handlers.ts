import type { HomeWidgetError } from "@t3tools/contracts/homeWidget";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";
import * as HomeWidgets from "../../../homeWidgets.ts";
import { afterRow, fitList } from "../../listAnswer.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { HomeWidgetToolkit } from "./tools.ts";

const PLACEMENT =
  "Saved. On their phone, the user long-presses the Home Screen, adds the RuCode widget, and picks this one by title. It updates when the RuCode app syncs.";

const toFailure = (error: HomeWidgetError) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message: error.message });

const linkedCallers = { refused: "change this environment's Home Screen widgets" } as const;

export const layer = McpToolAccess.toLayer(HomeWidgetToolkit, {
  t3_widget_set: McpToolAccess.writes(
    ({ id, title, elements }) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const widgets = yield* HomeWidgets.HomeWidgetService;
        const widget = yield* widgets
          .set({ id, content: { title, elements }, threadId: scope.thread?.threadId })
          .pipe(Effect.mapError(toFailure));
        return { widget, placement: PLACEMENT };
      }),
    { linkedCallers },
  ),
  t3_widget_list: McpToolAccess.reads(({ id, after }) =>
    Effect.gen(function* () {
      const service = yield* HomeWidgets.HomeWidgetService;
      const { widgets } = yield* service.list().pipe(Effect.mapError(toFailure));
      if (id !== undefined) {
        const widget = widgets.find((row) => row.id === id);
        if (widget === undefined) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "No Home Screen widget has that id.",
          });
        }
        return { widgets: [widget] };
      }
      const page = after === undefined ? widgets : afterRow(widgets, (row) => row.id, after);
      if (page === undefined) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "No listed widget has that id. List again without `after`.",
        });
      }
      return fitList({
        rows: page,
        render: (widgets, leftOut, more) => ({
          widgets,
          ...(leftOut === undefined ? {} : { leftOut }),
          more,
        }),
        shorten: (widget) => ({ ...widget, elements: [], contentLeftOut: true }),
      });
    }),
  ),
  t3_widget_delete: McpToolAccess.writes(
    ({ id }) =>
      HomeWidgets.HomeWidgetService.pipe(
        Effect.flatMap((widgets) => widgets.delete(id)),
        Effect.mapError(toFailure),
      ),
    { linkedCallers },
  ),
});
