import React from "react";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import DataTable from "./DataTable.jsx";

const rows = [
  { id: 1, name: "Charlie", qty: 30, note: "c" },
  { id: 2, name: "alpha", qty: 5, note: "" },
  { id: 3, name: "Bravo", qty: 100, note: null },
];
const columns = [
  { key: "name", header: "Name", sortable: true, render: (r) => <b data-testid="cell">{r.name}</b> },
  { key: "qty", header: "Qty", sortable: true, align: "right" },
  { key: "note", header: "Note", sortable: true },
];
const names = () => screen.getAllByTestId("cell").map((n) => n.textContent);

describe("DataTable rendering", () => {
  it("renders headers, custom cells and a fallback for empty values", () => {
    render(<DataTable label="Things" columns={columns} rows={rows} />);
    expect(screen.getByRole("table", { name: "Things" })).toBeInTheDocument();
    expect(screen.getAllByRole("columnheader").map((h) => h.textContent)).toEqual(["Name↕", "Qty↕", "Note↕"]);
    expect(names()).toEqual(["Charlie", "alpha", "Bravo"]);
    expect(screen.getAllByText("—").length).toBe(2); // null and empty-string notes
  });

  it("labels cells with their column for the stacked small-screen layout", () => {
    const { container } = render(<DataTable label="Things" columns={columns} rows={rows} />);
    expect(container.querySelectorAll('td[data-label="Qty"]').length).toBe(3);
    expect(container.querySelector(".dt-scroll")).toBeTruthy();
  });
});

describe("DataTable sorting", () => {
  it("sorts client-side ascending then descending with aria-sort", async () => {
    const user = userEvent.setup();
    render(<DataTable label="Things" columns={columns} rows={rows} />);
    const header = screen.getByRole("columnheader", { name: /Name/ });
    expect(header).toHaveAttribute("aria-sort", "none");
    await user.click(screen.getByRole("button", { name: /Sort by Name/ }));
    expect(names()).toEqual(["alpha", "Bravo", "Charlie"]);
    expect(header).toHaveAttribute("aria-sort", "ascending");
    await user.click(screen.getByRole("button", { name: /Sort by Name/ }));
    expect(names()).toEqual(["Charlie", "Bravo", "alpha"]);
    expect(header).toHaveAttribute("aria-sort", "descending");
  });

  it("keeps empty values last in both directions", async () => {
    const user = userEvent.setup();
    render(<DataTable label="Things" columns={columns} rows={rows} />);
    await user.click(screen.getByRole("button", { name: /Sort by Note/ }));
    expect(names()[0]).toBe("Charlie");
    await user.click(screen.getByRole("button", { name: /Sort by Note/ }));
    expect(names()[0]).toBe("Charlie");
  });

  it("sorts numbers numerically", async () => {
    const user = userEvent.setup();
    render(<DataTable label="Things" columns={columns} rows={rows} />);
    await user.click(screen.getByRole("button", { name: /Sort by Qty/ }));
    expect(names()).toEqual(["alpha", "Charlie", "Bravo"]);
  });

  it("controlled (server) sorting reports the change and does not reorder rows itself", async () => {
    const user = userEvent.setup();
    const onSortChange = vi.fn();
    render(<DataTable label="Things" columns={columns} rows={rows} sort={{ key: "qty", order: "desc" }} onSortChange={onSortChange} />);
    expect(screen.getByRole("columnheader", { name: /Qty/ })).toHaveAttribute("aria-sort", "descending");
    await user.click(screen.getByRole("button", { name: /Sort by Qty/ }));
    expect(onSortChange).toHaveBeenCalledWith({ key: "qty", order: "asc" });
    await user.click(screen.getByRole("button", { name: /Sort by Name/ }));
    expect(onSortChange).toHaveBeenLastCalledWith({ key: "name", order: "asc" });
    expect(names()).toEqual(["Charlie", "alpha", "Bravo"]);
  });

  it("is keyboard operable", async () => {
    const user = userEvent.setup();
    render(<DataTable label="Things" columns={columns} rows={rows} />);
    screen.getByRole("button", { name: /Sort by Name/ }).focus();
    await user.keyboard("{Enter}");
    expect(names()[0]).toBe("alpha");
  });
});

describe("DataTable search", () => {
  it("filters client-side and shows the filtered empty message", async () => {
    const user = userEvent.setup();
    render(<DataTable label="Things" noun="things" columns={columns} rows={rows} clientSearch={{ fields: ["name"], label: "Find" }} />);
    await user.type(screen.getByLabelText("Find"), "bra");
    expect(names()).toEqual(["Bravo"]);
    await user.clear(screen.getByLabelText("Find"));
    await user.type(screen.getByLabelText("Find"), "zzz");
    expect(screen.getByText("No things match the current filters.")).toBeInTheDocument();
  });
});

describe("DataTable pagination", () => {
  const many = Array.from({ length: 12 }, (_, i) => ({ id: i + 1, name: `n${String(i + 1).padStart(2, "0")}` }));
  const cols = [{ key: "name", header: "Name", render: (r) => <span data-testid="cell">{r.name}</span> }];

  it("pages client-side and supports configurable page sizes", async () => {
    const user = userEvent.setup();
    render(<DataTable label="Things" columns={cols} rows={many} clientPagination={{ pageSize: 5, pageSizeOptions: [5, 10] }} />);
    expect(names()).toHaveLength(5);
    expect(screen.getByText("Showing 1–5 of 12 records")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Next" }));
    expect(names()[0]).toBe("n06");
    await user.click(screen.getByRole("button", { name: "Next" }));
    expect(names()).toEqual(["n11", "n12"]);
    expect(screen.getByRole("button", { name: "Next" })).toBeDisabled();
    await user.selectOptions(screen.getByLabelText("Rows per page"), "10");
    expect(names()).toHaveLength(10);
    expect(screen.getByText("Page 1 of 2")).toBeInTheDocument();
  });

  it("server-side paging asks the caller for pages and never slices rows", async () => {
    const user = userEvent.setup();
    const onPageChange = vi.fn();
    render(<DataTable label="Things" columns={cols} rows={many.slice(0, 5)} pagination={{ page: 2, pageSize: 5, total: 12, onPageChange }} />);
    expect(names()).toHaveLength(5);
    expect(screen.getByText("Page 2 of 3")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Next" }));
    expect(onPageChange).toHaveBeenCalledWith(3);
    await user.click(screen.getByRole("button", { name: "Previous" }));
    expect(onPageChange).toHaveBeenCalledWith(1);
  });
});

describe("DataTable selection", () => {
  it("selects rows, selects all on the page and clears; reports keys", async () => {
    const user = userEvent.setup();
    const onSelectionChange = vi.fn();
    render(
      <DataTable
        label="Things"
        columns={columns}
        rows={rows}
        selectable
        rowLabel={(r) => r.name}
        onSelectionChange={onSelectionChange}
        bulkActions={(keys) => <button type="button">Bulk ({keys.length})</button>}
      />
    );
    await user.click(screen.getByRole("checkbox", { name: "Select alpha" }));
    expect(onSelectionChange).toHaveBeenLastCalledWith([2]);
    expect(screen.getByText("1 selected")).toBeInTheDocument();
    expect(screen.getByRole("checkbox", { name: "Select all records on this page" }).indeterminate).toBe(true);
    await user.click(screen.getByRole("checkbox", { name: "Select all records on this page" }));
    expect(screen.getByText("3 selected")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Bulk (3)" })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Clear selection" }));
    expect(screen.queryByText(/selected/)).toBeNull();
  });
});

describe("DataTable row actions", () => {
  it("renders only the actions the caller supplies and invokes them with the row", async () => {
    const user = userEvent.setup();
    const onDelete = vi.fn();
    render(
      <DataTable
        label="Things"
        columns={columns}
        rows={rows}
        rowLabel={(r) => r.name}
        rowActions={(r) => [
          { id: "open", label: "Open", onSelect: () => {} },
          { id: "delete", label: "Delete", hidden: r.id !== 1, onSelect: onDelete },
        ]}
      />
    );
    expect(screen.getAllByRole("button", { name: /^Open / })).toHaveLength(3);
    expect(screen.getAllByRole("button", { name: /^Delete / })).toHaveLength(1);
    await user.click(screen.getByRole("button", { name: "Delete Charlie" }));
    expect(onDelete).toHaveBeenCalledWith(rows[0]);
  });

  it("disabled actions explain why and do not fire", async () => {
    const user = userEvent.setup();
    const fn = vi.fn();
    render(
      <DataTable label="T" columns={columns} rows={[rows[0]]} rowActions={() => [{ id: "x", label: "Edit", disabled: true, disabledReason: "Locked", onSelect: fn }]} />
    );
    const btn = screen.getByRole("button", { name: "Edit" });
    expect(btn).toBeDisabled();
    expect(btn).toHaveAttribute("title", "Locked");
    await user.click(btn);
    expect(fn).not.toHaveBeenCalled();
  });

  it("collapses many actions into a keyboard-navigable menu", async () => {
    const user = userEvent.setup();
    const second = vi.fn();
    const acts = [1, 2, 3, 4].map((n) => ({ id: `a${n}`, label: `Act ${n}`, onSelect: n === 2 ? second : () => {} }));
    render(<DataTable label="T" columns={columns} rows={[rows[0]]} rowLabel={(r) => r.name} rowActions={() => acts} />);
    const trigger = screen.getByRole("button", { name: "Actions for Charlie" });
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    await user.click(trigger);
    expect(trigger).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByRole("menuitem", { name: "Act 1" })).toHaveFocus();
    await user.keyboard("{ArrowDown}{Enter}");
    expect(second).toHaveBeenCalledWith(rows[0]);
    expect(screen.queryByRole("menu")).toBeNull();
    expect(trigger).toHaveFocus();
    await user.click(trigger);
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("menu")).toBeNull();
  });
});

describe("DataTable states", () => {
  it("shows loading, then keeps rows visible but busy on reload", () => {
    const { rerender } = render(<DataTable label="T" noun="things" columns={columns} rows={[]} loading />);
    expect(screen.getByText("Loading things…")).toBeInTheDocument();
    rerender(<DataTable label="T" noun="things" columns={columns} rows={rows} loading />);
    expect(names()).toHaveLength(3);
    expect(screen.getByRole("table")).toHaveAttribute("aria-busy", "true");
  });

  it("distinguishes empty from filtered-empty", () => {
    const { rerender } = render(<DataTable label="T" noun="things" columns={columns} rows={[]} />);
    expect(screen.getByText("No things yet.")).toBeInTheDocument();
    rerender(<DataTable label="T" noun="things" columns={columns} rows={[]} isFiltered />);
    expect(screen.getByText("No things match the current filters.")).toBeInTheDocument();
  });

  it("shows the shared error notice with a retry that calls back", async () => {
    const user = userEvent.setup();
    const onRetry = vi.fn();
    const err = Object.assign(new Error("boom"), { status: 503 });
    render(<DataTable label="T" noun="things" columns={columns} rows={[]} error={err} onRetry={onRetry} />);
    expect(screen.getByText("Temporarily unavailable")).toBeInTheDocument();
    expect(screen.queryByText("No things yet.")).toBeNull();
    await user.click(screen.getByRole("button", { name: /try again/i }));
    expect(onRetry).toHaveBeenCalled();
  });
});
