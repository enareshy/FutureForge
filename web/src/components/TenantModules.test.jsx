import React from "react";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../api.js", () => ({
  deployment: { features: vi.fn(), tenantModules: vi.fn(), tenantUsage: vi.fn(), setTenantModule: vi.fn(), removeTenantModule: vi.fn(), snapshotTenantUsage: vi.fn() },
}));

import { deployment } from "../api.js";
import TenantModules from "./TenantModules.jsx";

const TENANT = { id: 4, name: "Acme" };

beforeEach(() => {
  vi.clearAllMocks();
  deployment.features.mockResolvedValue({ items: [{ feature_code: "mes_core", name: "MES core", category: "modules" }, { feature_code: "pdm", name: "Product data management", category: "engineering" }, { feature_code: "audit", name: "Audit", category: "core" }] });
  deployment.tenantModules.mockResolvedValue({
    licenses: [{ module_code: "pdm", enabled: false, valid_from: null, valid_to: null }],
    access: { mes_core: { available: false, installation: true, license: "no_license" }, pdm: { available: false, installation: true, license: "license_disabled" } },
  });
  deployment.tenantUsage.mockResolvedValue({ from: "2026-12-01", to: "2026-12-04", modules: { pdm: { requests_read: 10, requests_write: 5, records: 42 } } });
  deployment.setTenantModule.mockResolvedValue({});
});

describe("customer module licences", () => {
  it("lists the product modules with what this customer may use and has used", async () => {
    render(<TenantModules tenant={TENANT} />);
    const mes = (await screen.findByText("MES core")).closest("tr");
    expect(within(mes).getByText("Not available")).toBeInTheDocument();
    expect(within(mes).getByText("Not licensed")).toBeInTheDocument();
    const pdm = screen.getByText("Product data management").closest("tr");
    expect(within(pdm).getByText("Switched off")).toBeInTheDocument();
    expect(within(pdm).getByText("15")).toBeInTheDocument(); // requests: 10 read + 5 write
    expect(within(pdm).getByText("42")).toBeInTheDocument(); // records
    expect(screen.queryByText("Audit")).toBeNull(); // core modules are not licensed per customer
  });

  it("opens a module for a date range", async () => {
    const user = userEvent.setup();
    render(<TenantModules tenant={TENANT} />);
    const mes = (await screen.findByText("MES core")).closest("tr");
    await user.type(within(mes).getByLabelText("MES core valid to"), "2027-06-30");
    await user.click(within(mes).getByRole("button", { name: "Open" }));
    await waitFor(() => expect(deployment.setTenantModule).toHaveBeenCalledWith(4, "mes_core", { enabled: true, valid_from: null, valid_to: "2027-06-30" }));
  });

  it("switches a module off and resets a customer's row", async () => {
    const user = userEvent.setup();
    render(<TenantModules tenant={TENANT} />);
    const pdm = (await screen.findByText("Product data management")).closest("tr");
    await user.click(within(pdm).getByRole("button", { name: "Switch off" }));
    await waitFor(() => expect(deployment.setTenantModule).toHaveBeenCalledWith(4, "pdm", { enabled: false }));
    await user.click(within(pdm).getByRole("button", { name: "Reset" }));
    await waitFor(() => expect(deployment.removeTenantModule).toHaveBeenCalledWith(4, "pdm"));
  });

  it("shows the server's refusal", async () => {
    deployment.setTenantModule.mockRejectedValue(new Error("Invalid module licence"));
    const user = userEvent.setup();
    render(<TenantModules tenant={TENANT} />);
    const mes = (await screen.findByText("MES core")).closest("tr");
    await user.click(within(mes).getByRole("button", { name: "Open" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Invalid module licence");
  });
});
