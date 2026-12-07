import React from "react";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../api.js", () => ({ mes: { changeovers: vi.fn(), saveChangeover: vi.fn(), deleteChangeover: vi.fn() } }));
import { mes } from "../../api.js";
import Changeovers from "./Changeovers.jsx";

beforeEach(() => {
  vi.clearAllMocks();
  mes.changeovers.mockResolvedValue({ items: [{ id: 1, node_id: 3, node_code: "CELL-1", from_group: "Steel", to_group: "Brass", minutes: 30 }, { id: 2, node_id: null, node_code: null, from_group: "Brass", to_group: "Steel", minutes: 15 }] });
  mes.saveChangeover.mockResolvedValue({});
  mes.deleteChangeover.mockResolvedValue({});
});

describe("Changeovers", () => {
  it("lists the times, with the default for all work centres marked", async () => {
    render(<Changeovers />);
    const table = await screen.findByRole("table", { name: "Changeover times" });
    expect(within(table).getByText("CELL-1")).toBeInTheDocument();
    expect(within(table).getByText("All work centres")).toBeInTheDocument();
    expect(within(table).getByText("30")).toBeInTheDocument();
  });

  it("saves a time for a work centre or for all, and shows the server's message when refused", async () => {
    mes.saveChangeover.mockRejectedValueOnce(new Error("from_group and to_group must differ"));
    render(<Changeovers />);
    await userEvent.type(await screen.findByLabelText("From setup group"), "Steel");
    await userEvent.type(screen.getByLabelText("To setup group"), "Steel");
    await userEvent.type(screen.getByLabelText("Minutes"), "20");
    await userEvent.click(screen.getByRole("button", { name: "Save changeover time" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("from_group and to_group must differ");
    await userEvent.clear(screen.getByLabelText("To setup group"));
    await userEvent.type(screen.getByLabelText("To setup group"), "Brass");
    await userEvent.type(screen.getByLabelText("Work centre code (empty: all)"), "CELL-1");
    await userEvent.click(screen.getByRole("button", { name: "Save changeover time" }));
    await waitFor(() => expect(mes.saveChangeover).toHaveBeenLastCalledWith({ node: "CELL-1", from_group: "Steel", to_group: "Brass", minutes: 20 }));
  });

  it("deletes a time", async () => {
    render(<Changeovers />);
    await userEvent.click(await screen.findByRole("button", { name: "Delete Steel to Brass at CELL-1" }));
    await waitFor(() => expect(mes.deleteChangeover).toHaveBeenCalledWith(1));
  });
});
