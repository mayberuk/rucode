// oxlint-disable-next-line t3code/no-dom-test-environment -- This test's required filename selects the web unit project.
// @vitest-environment jsdom

import {
  AuthRequestsAnswerScope,
  AuthStandardClientScopes,
  EnvironmentId,
  type AuthEnvironmentScope,
} from "@t3tools/contracts";
import { GTProvider } from "gt-react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeAll, expect, it, vi } from "vite-plus/test";

import { initializeI18n } from "~/i18n/initializeI18n";
import { useEnvironmentSessionState } from "~/state/session";
import { SessionPermissions } from "./SessionPermissions";

vi.mock(import("~/state/session"), () => ({
  useEnvironmentSessionState: vi.fn(),
}));

const environmentId = EnvironmentId.make("local");

beforeAll(initializeI18n);

function renderPermissionRows(scopes: readonly AuthEnvironmentScope[]) {
  vi.mocked(useEnvironmentSessionState).mockReturnValue({
    data: {
      authenticated: true,
      scopes,
      permissions: scopes,
      auth: {
        policy: "remote-reachable",
        bootstrapMethods: ["one-time-token"],
        sessionMethods: ["bearer-access-token"],
        sessionCookieName: "t3_session",
      },
    },
    hasError: false,
    isPending: false,
  });

  const container = document.createElement("div");
  container.innerHTML = renderToStaticMarkup(
    <GTProvider locale="en" translations={{}}>
      <SessionPermissions environmentId={environmentId} connected />
    </GTProvider>,
  );
  return Array.from(container.querySelectorAll("ul > li"), (row) =>
    Array.from(row.children, (cell) => cell.textContent),
  );
}

it("omits Answer questions from the standard client permissions list", () => {
  const rows = renderPermissionRows(AuthStandardClientScopes);

  expect(rows).toContainEqual(["View environment", "Allowed"]);
  expect(rows.map(([label]) => label)).not.toContain("Answer questions");
});

it("shows Answer questions as Allowed for an answer-only session", () => {
  const rows = renderPermissionRows([AuthRequestsAnswerScope]);

  expect(rows).toContainEqual(["Answer questions", "Allowed"]);
});
