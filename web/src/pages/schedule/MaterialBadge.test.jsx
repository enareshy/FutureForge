import React from "react";
import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import MaterialBadge, { materialText } from "./MaterialBadge.jsx";

const line = (extra) => ({ item: "NUT", status: "short", shortfall: 4, supply: [], risks: [], ...extra });

describe("MaterialBadge", () => {
  it("says each state in plain words", () => {
    expect(materialText({ status: "ready", lines: [line({ status: "ready" })] })).toBe("Material ready");
    expect(materialText({ status: "expected", availableBy: "2027-01-12", lines: [line({ status: "expected", supply: [{ ref: "PO-000123" }] })] })).toBe("Expected 2027-01-12 (PO-000123)");
    expect(materialText({ status: "at_risk", lines: [line({ status: "at_risk", risks: ["late", "unconfirmed"], supply: [{ ref: "PO-000124" }] })] })).toBe("At risk: late, unconfirmed (PO-000124)");
    expect(materialText({ status: "short", purchasingAvailable: true, lines: [line({ risks: ["nothing on order"] })] })).toBe("Short: nothing on order");
    expect(materialText({ status: "short", purchasingAvailable: false, lines: [line()] })).toBe("Short: by 4 (purchasing not available)");
    expect(materialText({ status: "not_checked", lines: [] })).toBe("");
    expect(materialText(null)).toBe("");
  });

  it("renders nothing when there is nothing to say, and a badge otherwise", () => {
    const { container, rerender } = render(<MaterialBadge outlook={{ status: "not_checked", lines: [] }} />);
    expect(container).toBeEmptyDOMElement();
    rerender(<MaterialBadge outlook={{ status: "expected", availableBy: "2027-01-12", lines: [line({ status: "expected", supply: [{ ref: "PO-000123" }] })] }} />);
    expect(screen.getByText("Expected 2027-01-12 (PO-000123)")).toBeInTheDocument();
  });
});
