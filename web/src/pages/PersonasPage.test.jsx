import React from "react";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

vi.mock("../api.js", () => ({ personas: { list: vi.fn(), homes: vi.fn(), roles: vi.fn(), unassigned: vi.fn(), people: vi.fn(), addPerson: vi.fn(), removePerson: vi.fn(), create: vi.fn(), update: vi.fn(), setRoles: vi.fn(), copy: vi.fn(), remove: vi.fn() },
  // D17: the helpers section reads the helpers (renaming off here)
  places: { helpers: vi.fn(() => Promise.resolve({ enabled: true, style: "characters", renaming: false, palette: [], places: [] })), saveHelpers: vi.fn() } }));
import { personas } from "../api.js";
import PersonasPage from "./PersonasPage.jsx";

const buyer = { id: 1, code: "buyer", name: "Buyer", description: "Places orders", home_key: "buying", home_path: "/procurement", plan_owner: false, people: 1, roles: [{ id: 9, code: "persona.buyer", name: "Buyer" }] };
const planner = { ...buyer, id: 2, code: "planner", name: "Planner", plan_owner: true, people: 0, roles: [] };

beforeEach(() => {
  vi.resetAllMocks();
  personas.list.mockResolvedValue({ items: [buyer, planner] });
  personas.homes.mockResolvedValue({ items: [{ key: "buying", label: "Buying", path: "/procurement" }] });
  personas.roles.mockResolvedValue({ items: [{ id: 9, code: "persona.buyer", name: "Buyer" }] });
  personas.unassigned.mockResolvedValue({ items: [{ id: 5, display_name: "Asha Rao", username: "asha" }] });
  personas.people.mockResolvedValue({ items: [{ id: 3, display_name: "Ravi K", username: "ravi" }] });
});

describe("personas page", () => {
  it("lists personas, shows the plan owner and the people under one", async () => {
    render(<PersonasPage />);
    expect(await screen.findByRole("region", { name: "Buyer" })).toBeInTheDocument();
    expect(screen.getByText("Plan owner")).toBeInTheDocument();
    await userEvent.click(screen.getAllByRole("button", { name: "People" })[0]);
    expect(await screen.findByText("Ravi K")).toBeInTheDocument();
  });

  it("adds an existing person with the main button", async () => {
    personas.addPerson.mockResolvedValue({ items: [] });
    render(<PersonasPage />);
    await userEvent.click((await screen.findAllByRole("button", { name: "People" }))[0]);
    await userEvent.selectOptions(await screen.findByLabelText("Person"), "5");
    await userEvent.click(screen.getByRole("button", { name: "Add person" }));
    await waitFor(() => expect(personas.addPerson).toHaveBeenCalledWith(1, { user_id: 5 }));
    expect(await screen.findByText("Added to Buyer.")).toBeInTheDocument();
  });

  it("removes a person, and a persona with people cannot be deleted", async () => {
    personas.removePerson.mockResolvedValue({ items: [] });
    render(<PersonasPage />);
    await userEvent.click((await screen.findAllByRole("button", { name: "People" }))[0]);
    await userEvent.click(await screen.findByRole("button", { name: "Remove Ravi K" }));
    await waitFor(() => expect(personas.removePerson).toHaveBeenCalledWith(1, 3));
    await userEvent.click(screen.getAllByRole("button", { name: "More" })[0]);
    expect(screen.getByRole("button", { name: "Delete" })).toBeDisabled();
  });
});
