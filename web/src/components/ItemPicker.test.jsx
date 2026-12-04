import React from "react";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../api.js", () => ({ pdm: { items: vi.fn() } }));

import { pdm } from "../api.js";
import ItemPicker from "./ItemPicker.jsx";

beforeEach(() => vi.clearAllMocks());

describe("item picker", () => {
  it("searches the product data and hands back the chosen part", async () => {
    pdm.items.mockResolvedValue({ items: [{ id: 1, item_number: "SEAL-004", name: "Mechanical seal" }] });
    const onPick = vi.fn();
    const user = userEvent.setup();
    render(<ItemPicker onPick={onPick} />);
    await user.type(screen.getByLabelText(/Search parts/), "seal");
    await user.click(await screen.findByRole("button", { name: /SEAL-004/ }));
    expect(pdm.items).toHaveBeenCalledWith("?q=seal&pageSize=8");
    expect(onPick).toHaveBeenCalledWith({ item_number: "SEAL-004", name: "Mechanical seal" });
  });

  it("says when nothing matches and does not search for one letter", async () => {
    pdm.items.mockResolvedValue({ items: [] });
    const user = userEvent.setup();
    render(<ItemPicker onPick={vi.fn()} />);
    await user.type(screen.getByLabelText(/Search parts/), "s");
    expect(pdm.items).not.toHaveBeenCalled();
    await user.type(screen.getByLabelText(/Search parts/), "x");
    expect(await screen.findByText(/No matching part/)).toBeInTheDocument();
  });
});
