import React from "react";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

vi.mock("../api.js", () => ({ registryLimits: { classes: vi.fn(), saveClass: vi.fn(), removeClass: vi.fn(), tenant: vi.fn(), saveTenant: vi.fn() } }));
import { registryLimits } from "../api.js";
import { SizeClasses, TenantIndexLimit } from "./RegistryLimits.jsx";

const classes = [
  { class_key: "S", name: "Small", expression_index_limit: 3, sort_order: 10, is_default: true, customers: 4 },
  { class_key: "M", name: "Medium", expression_index_limit: 5, sort_order: 20, is_default: false, customers: 0 },
];

beforeEach(() => {
  vi.resetAllMocks();
  registryLimits.classes.mockResolvedValue({ items: classes });
});

describe("size classes", () => {
  it("shows the classes, saves a changed limit, adds a class, removes one", async () => {
    registryLimits.saveClass.mockResolvedValue({ items: classes });
    registryLimits.removeClass.mockResolvedValue({ items: [classes[0]] });
    render(<SizeClasses />);
    const limit = await screen.findByLabelText("Index limit of M");
    await userEvent.clear(limit);
    await userEvent.type(limit, "6");
    await userEvent.click(screen.getAllByRole("button", { name: "Save" })[1]);
    await waitFor(() => expect(registryLimits.saveClass).toHaveBeenCalledWith("M", expect.objectContaining({ name: "Medium", expression_index_limit: 6, is_default: false })));
    expect(await screen.findByText("Size class M saved.")).toBeInTheDocument();

    await userEvent.type(screen.getByLabelText("New class key"), "XXL");
    await userEvent.type(screen.getByLabelText("New class name"), "Giant");
    await userEvent.type(screen.getByLabelText("New class index limit"), "20");
    await userEvent.click(screen.getByRole("button", { name: "Add size class" }));
    await waitFor(() => expect(registryLimits.saveClass).toHaveBeenCalledWith("XXL", expect.objectContaining({ name: "Giant", expression_index_limit: 20 })));

    expect(screen.getAllByRole("button", { name: "Remove" })[0]).toBeDisabled(); // the default class
    await userEvent.click(screen.getAllByRole("button", { name: "Remove" })[1]);
    await waitFor(() => expect(registryLimits.removeClass).toHaveBeenCalledWith("M"));
  });

  it("makes another class the default and shows a refusal", async () => {
    registryLimits.saveClass.mockRejectedValue(new Error("this is the default class"));
    render(<SizeClasses />);
    await userEvent.click(await screen.findByLabelText("M is the default"));
    expect(await screen.findByRole("alert")).toHaveTextContent("default class");
    expect(registryLimits.saveClass).toHaveBeenCalledWith("M", expect.objectContaining({ is_default: true }));
  });
});

describe("one customer's index limit", () => {
  const tenant = { id: 7, name: "Acme" };
  const view = (over) => ({ tenant: { id: 7 }, size_class: null, expression_index_limit: null, has_registry: true, index_limit: { size_class: "S", size_class_name: "Small", limit: 3, source: "size_class" }, ...over });

  it("shows the limit in force and saves a class and an own limit", async () => {
    registryLimits.tenant.mockResolvedValue(view());
    registryLimits.saveTenant.mockResolvedValue(view({ size_class: "M", expression_index_limit: 2, index_limit: { size_class: "M", size_class_name: "Medium", limit: 2, source: "plan" } }));
    render(<TenantIndexLimit tenant={tenant} />);
    expect(await screen.findByText(/size class S — Small/)).toBeInTheDocument();
    await userEvent.selectOptions(screen.getByLabelText("Size class"), "M");
    await userEvent.type(screen.getByLabelText("Own limit"), "2");
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(registryLimits.saveTenant).toHaveBeenCalledWith(7, { size_class: "M", expression_index_limit: 2 }));
    expect(await screen.findByText(/the customer's own number/)).toBeInTheDocument();
  });

  it("disables saving for a customer without a registry yet", async () => {
    registryLimits.tenant.mockResolvedValue(view({ has_registry: false }));
    render(<TenantIndexLimit tenant={tenant} />);
    expect(await screen.findByText(/no registry yet/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
  });
});
