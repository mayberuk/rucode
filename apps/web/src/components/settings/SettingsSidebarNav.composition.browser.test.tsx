import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { act, render } from "../../../test/render";
import { SidebarProvider } from "../ui/sidebar";
import { SettingsSidebarNav } from "./SettingsSidebarNav";
import { type SettingsSearchItem } from "./settingsSearch";

const THEME_ITEM: SettingsSearchItem = { id: "theme", title: "Theme", to: "/settings/appearance" };
const settingsSearch = vi.hoisted((): { items: ReadonlyArray<SettingsSearchItem> } => ({
  items: [],
}));

function setup(items: ReadonlyArray<SettingsSearchItem> = [THEME_ITEM]) {
  settingsSearch.items = items;
}

vi.mock("./useAvailableSettingsSearchItems", () => ({
  useAvailableSettingsSearchItems: () => settingsSearch.items,
  useHasSecretProvidersEnvironment: () => false,
  useHasMcpGatewayEnvironment: () => false,
}));
vi.mock("../chat/GlobalVoiceInputIndicator", () => ({ GlobalVoiceInputIndicator: () => null }));

it("ignores composing keys in the search", async () => {
  setup();
  await using screen = await render(
    <SidebarProvider defaultOpen>
      <SettingsSidebarNav pathname="/settings/general" />
    </SidebarProvider>,
    { router: "/settings/general" },
  );
  const search = page.getByRole("combobox", { name: "Search settings" });
  await search.fill("theme");
  await expect.element(page.getByRole("option", { name: /Theme/ })).toBeVisible();

  for (const composition of [
    { key: "Enter", isComposing: true, keyCode: 13 },
    { key: "Enter", isComposing: false, keyCode: 229 },
    { key: "Escape", isComposing: true, keyCode: 27 },
    { key: "Escape", isComposing: false, keyCode: 229 },
    { key: "ArrowDown", isComposing: true, keyCode: 40 },
    { key: "ArrowUp", isComposing: true, keyCode: 38 },
  ]) {
    const event = new KeyboardEvent("keydown", { ...composition, bubbles: true, cancelable: true });
    await act(() => search.element().dispatchEvent(event));
    expect(event.defaultPrevented, JSON.stringify(composition)).toBe(false);
    expect(screen.router?.state.location.pathname).toBe("/settings/general");
    await expect.element(search).toHaveValue("theme");
  }

  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() =>
    expect(screen.router?.state.location.pathname).toBe("/settings/appearance"),
  );
});

it("lists Coordinators and machines under Connections and opens it", async () => {
  setup();
  await using screen = await render(
    <SidebarProvider defaultOpen>
      <SettingsSidebarNav pathname="/settings/general" />
    </SidebarProvider>,
    { router: "/settings/general" },
  );
  const connections = page.getByRole("group", { name: "Connections" });
  const sections = Array.from(
    connections.element().querySelectorAll<HTMLElement>("[data-settings-section]"),
    (row) => [row.dataset.settingsSection, row.textContent],
  );
  expect(sections).toEqual([
    ["/settings/connections", "Environments"],
    ["/settings/coordinators", "Coordinators and machines"],
    ["/settings/access", "Sharing & access"],
  ]);

  await userEvent.click(connections.getByRole("button", { name: "Coordinators and machines" }));
  await vi.waitFor(() =>
    expect(screen.router?.state.location.pathname).toBe("/settings/coordinators"),
  );
});

it("lists Accounts under Agents after Providers and opens it", async () => {
  setup();
  await using screen = await render(
    <SidebarProvider defaultOpen>
      <SettingsSidebarNav pathname="/settings/general" />
    </SidebarProvider>,
    { router: "/settings/general" },
  );
  const agents = page.getByRole("group", { name: "Agents" });
  const sections = Array.from(
    agents.element().querySelectorAll<HTMLElement>("[data-settings-section]"),
    (row) => [row.dataset.settingsSection, row.textContent],
  );
  expect(sections).toEqual([
    ["/settings/providers", "Providers"],
    ["/settings/accounts", "Accounts"],
    ["/settings/threads", "Threads"],
    ["/settings/browser", "Browser"],
    ["/settings/devices", "Devices"],
    ["/settings/scheduled-tasks", "Scheduled tasks"],
  ]);

  await userEvent.click(agents.getByRole("button", { name: "Accounts" }));
  await vi.waitFor(() => expect(screen.router?.state.location.pathname).toBe("/settings/accounts"));
});
