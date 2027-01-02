import React from "react";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { ProjectGraph } from "./ProjectGraph.tsx";

const node = (i, stage, extra = {}) => ({ id: `t:${stage}${i}`, type: "t", number: `${stage.toUpperCase()}-${i}`, label: `thing ${i}`, stage, shared: false, href: `/go/${stage}${i}`, ...extra });
const graph = (n = 2) => ({
  stages: [{ key: "project", label: "Project", count: 1 }, { key: "production", label: "Production", count: n }, { key: "purchasing", label: "Purchasing", count: 1, hidden: 2 }],
  nodes: [node(0, "project"), ...Array.from({ length: n }, (_, i) => node(i, "production")), node(0, "purchasing", { shared: true })],
  edges: [{ from: "t:project0", to: "t:production0", kind: "makes" }, { from: "t:project0", to: "t:purchasing0", kind: "buys", share: { quantity: 60, amount: 600 } }],
});

describe("ProjectGraph", () => {
  it("draws a column per stage with its records, and says what is hidden", () => {
    render(<ProjectGraph graph={graph()} currency="USD" onOpen={() => {}} />);
    expect(screen.getByRole("group", { name: "Project" })).toBeInTheDocument();
    const production = screen.getByRole("group", { name: "Production" });
    expect(within(production).getAllByRole("button")).toHaveLength(2);
    expect(screen.getByText("2 more you may not open")).toBeInTheDocument();
  });
  it("shows a shared record dashed with the project's share", () => {
    render(<ProjectGraph graph={graph()} currency="USD" onOpen={() => {}} />);
    const shared = screen.getByRole("button", { name: /PURCHASING-0/ });
    expect(shared).toHaveAttribute("data-shared", "true");
    expect(screen.getByText("USD 600.00")).toBeInTheDocument();
  });
  it("opens a record by click or keyboard", async () => {
    const onOpen = vi.fn();
    const user = userEvent.setup();
    render(<ProjectGraph graph={graph()} currency="USD" onOpen={onOpen} />);
    await user.click(screen.getByRole("button", { name: /PRODUCTION-1/ }));
    expect(onOpen).toHaveBeenCalledWith("/go/production1");
    screen.getByRole("button", { name: /PROJECT-0/ }).focus();
    await user.keyboard("{Enter}");
    expect(onOpen).toHaveBeenLastCalledWith("/go/project0");
  });
  it("shows the first 12 of a long column and the rest on request", async () => {
    const user = userEvent.setup();
    render(<ProjectGraph graph={graph(15)} currency="USD" onOpen={() => {}} />);
    const production = screen.getByRole("group", { name: "Production" });
    expect(within(production).getAllByRole("button", { name: /PRODUCTION-/ })).toHaveLength(12);
    await user.click(within(production).getByRole("button", { name: "Show 3 more" }));
    expect(within(production).getAllByRole("button", { name: /PRODUCTION-/ })).toHaveLength(15);
  });
});
