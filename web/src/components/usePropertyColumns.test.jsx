import React from "react";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../api.js", () => ({ properties: { columns: vi.fn() } }));

import { properties } from "../api.js";
import usePropertyColumns from "./usePropertyColumns.jsx";

const RESULT = {
  definitions: [
    { id: 1, code: "owner_team", label: "Owner team" },
    { id: 2, code: "hazard_class", label: "Hazard class" },
  ],
  defaults: ["owner_team"],
  values: { 7: { owner_team: "Pumps", hazard_class: "flammable" } },
};
const ROWS = [{ id: 7, name: "Seal" }];

function Table() {
  const cols = usePropertyColumns("pdm_item", ROWS);
  return (
    <table>
      <thead><tr><th>Name</th>{cols.headers}<th>{cols.chooser}</th></tr></thead>
      <tbody>{ROWS.map((r) => <tr key={r.id}><td>{r.name}</td>{cols.cells(r)}<td /></tr>)}</tbody>
    </table>
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  window.localStorage.clear();
  properties.columns.mockResolvedValue(RESULT);
});

describe("property columns in a list", () => {
  it("shows the administrator's default columns, and lets the user add another and remembers it", async () => {
    const user = userEvent.setup();
    render(<Table />);
    expect(await screen.findByText("Pumps")).toBeInTheDocument();
    expect(screen.queryByText("flammable")).toBeNull();
    await user.click(screen.getByRole("button", { name: "Columns" }));
    await user.click(screen.getByLabelText("Hazard class"));
    await waitFor(() => expect(properties.columns).toHaveBeenLastCalledWith("pdm_item", [7], ["owner_team", "hazard_class"]));
    expect(JSON.parse(window.localStorage.getItem("ff.columns.pdm_item"))).toEqual(["owner_team", "hazard_class"]);
  });

  it("offers no chooser when the customer has no properties", async () => {
    properties.columns.mockResolvedValue({ definitions: [], defaults: [], values: {} });
    render(<Table />);
    await waitFor(() => expect(properties.columns).toHaveBeenCalled());
    expect(screen.queryByRole("button", { name: "Columns" })).toBeNull();
  });
});

describe("property columns refresh", () => {
  it("fetches again when told to, so a value saved elsewhere shows without a reload", async () => {
    function Probe() {
      const cols = usePropertyColumns("pdm_item", ROWS);
      return <button onClick={cols.reload}>again</button>;
    }
    const user = userEvent.setup();
    render(<Probe />);
    await waitFor(() => expect(properties.columns).toHaveBeenCalledTimes(1));
    await user.click(screen.getByRole("button", { name: "again" }));
    await waitFor(() => expect(properties.columns).toHaveBeenCalledTimes(2));
  });
});
