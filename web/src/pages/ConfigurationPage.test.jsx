import React from "react";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../api.js", () => ({
  iam: { config: vi.fn(), tenants: vi.fn(), orgs: vi.fn(), tenantConfig: vi.fn(), updateTenantConfig: vi.fn(), updateConfig: vi.fn(), updatePlatformSettings: vi.fn() },
}));

import { iam } from "../api.js";
import ConfigurationPage from "./ConfigurationPage.jsx";

const KEY = "manufacturing_quality.readiness_pass_threshold";
const definitions = [
  { key: KEY, value_type: "number", default: 80, scopes: ["system", "tenant", "organization"], system_only: 0 },
  { key: "org.allow_multi_site", value_type: "boolean", default: true, scopes: ["system", "tenant", "organization"], system_only: 0 },
];
const at = (value, source) => ({ definitions, system: {}, effective: [{ key: KEY, value, source }, { key: "org.allow_multi_site", value: true, source: "system" }] });

beforeEach(() => {
  vi.clearAllMocks();
  iam.tenants.mockResolvedValue({ items: [] });
  iam.orgs.mockResolvedValue({ items: [{ id: 5, name: "Main plant", kind: "plant" }] });
  iam.config.mockImplementation((qs) => Promise.resolve(qs ? at(85, "organization") : at(80, "default")));
  iam.updateConfig.mockResolvedValue({});
});

const openPlant = async (user) => {
  render(<ConfigurationPage />);
  await user.selectOptions(await screen.findByLabelText("Scope"), "organization");
  await user.selectOptions(await screen.findByLabelText("Organization"), "5");
  return (await screen.findByText(KEY)).closest("tr");
};

describe("scoped configuration", () => {
  it("takes an override off so the inherited value applies again", async () => {
    const user = userEvent.setup();
    const row = await openPlant(user);
    await waitFor(() => expect(within(row).getByText("organization")).toBeInTheDocument());
    await user.click(within(row).getByRole("button", { name: `Use inherited value for ${KEY}` }));
    expect(within(row).getByText("Inherited after saving")).toBeInTheDocument();
    iam.config.mockImplementation(() => Promise.resolve(at(80, "default")));
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(iam.updateConfig).toHaveBeenCalledWith({ scope: "organization", scopeId: 5, values: { [KEY]: null } }));
    expect(await screen.findByText("Configuration saved. Lower scopes override higher ones.")).toBeInTheDocument();
  });

  it("offers Use inherited only on a value set at this scope", async () => {
    const user = userEvent.setup();
    await openPlant(user);
    const other = screen.getByText("org.allow_multi_site").closest("tr");
    expect(within(other).queryByRole("button", { name: /Use inherited/ })).toBeNull();
  });

  it("typing a value after Use inherited sets that value instead", async () => {
    const user = userEvent.setup();
    const row = await openPlant(user);
    await waitFor(() => expect(within(row).getByText("organization")).toBeInTheDocument());
    await user.click(within(row).getByRole("button", { name: `Use inherited value for ${KEY}` }));
    await user.type(within(row).getByRole("textbox"), "90");
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(iam.updateConfig).toHaveBeenCalledWith({ scope: "organization", scopeId: 5, values: { [KEY]: "90" } }));
  });
});
