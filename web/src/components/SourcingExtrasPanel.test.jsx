import React from "react";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../api.js", () => ({
  procurement: {
    sourcingFiles: vi.fn(), addSourcingFile: vi.fn(), removeSourcingFile: vi.fn(), sourcingQuestions: vi.fn(), askSourcingQuestion: vi.fn(), answerSourcingQuestion: vi.fn(),
    sourcingAddenda: vi.fn(), addSourcingAddendum: vi.fn(), sourcingRounds: vi.fn(), startSourcingRound: vi.fn(), sourcingRanking: vi.fn(), awardSourcing: vi.fn(),
  },
}));

import { procurement } from "../api.js";
import SourcingExtrasPanel from "./SourcingExtrasPanel.jsx";

const event = (extra = {}) => ({
  number: "SRC-000001", status: "RFP_ISSUED", lines: [{ id: 1, item_number: "PS-A", quantity: 10 }, { id: 2, item_number: "PS-B", quantity: 20 }],
  bidders: [{ id: 1, code: "V1" }, { id: 2, code: "V2" }], bids: [{ id: 5, vendor: { code: "V1" } }, { id: 6, vendor: { code: "V2" } }], ...extra,
});

beforeEach(() => {
  vi.clearAllMocks();
  procurement.sourcingFiles.mockResolvedValue({ items: [{ id: 1, title: "Drawing", file_reference: "files/d.pdf", kind: "event" }] });
  procurement.sourcingQuestions.mockResolvedValue({ items: [{ id: 3, vendor: "V1", question: "Which finish?", answer: null, shared: true }] });
  procurement.sourcingAddenda.mockResolvedValue({ items: [{ addendum_no: 1, text: "Revision B" }], bids_before_latest_addendum: ["V1"] });
  procurement.sourcingRounds.mockResolvedValue({ current_round: 2, vendors: [{ vendor: "V1", offers: [{ round: 1, total: 1000, currency: "INR" }, { round: 2, total: 900, currency: "INR" }], change_percent: -10 }] });
  procurement.sourcingRanking.mockResolvedValue({ default_currency: "INR", missing_rates: ["EUR/INR"], items: [
    { bid_id: 5, vendor: "V1", rank: 1, currency: "INR", total: 1000, converted_total: 1000, rate: 1, over_lowest_percent: 0 },
    { bid_id: 6, vendor: "V3", rank: null, currency: "EUR", total: 100, converted_total: null, rate: null, over_lowest_percent: null },
  ] });
  for (const fn of ["addSourcingFile", "removeSourcingFile", "askSourcingQuestion", "answerSourcingQuestion", "addSourcingAddendum", "startSourcingRound", "awardSourcing"]) procurement[fn].mockResolvedValue({});
});

describe("SourcingExtrasPanel", () => {
  it("shows files, questions, addenda with the stale bids, the rounds and the ranking with the missing rate", async () => {
    render(<SourcingExtrasPanel event={event()} onChanged={() => {}} />);
    expect(await screen.findByText("files/d.pdf")).toBeInTheDocument();
    expect(screen.getByText(/Which finish\?/)).toBeInTheDocument();
    expect(screen.getByText(/Bids made before the latest addendum: V1/)).toBeInTheDocument();
    expect(screen.getByLabelText("Offers by round")).toHaveTextContent("round 1 1,000.00 INR → round 2 900.00 INR (-10%)");
    expect(screen.getByLabelText("Ranking")).toHaveTextContent("no rate");
    expect(screen.getByText(/No exchange rate for EUR\/INR/)).toBeInTheDocument();
  });

  it("answers a question and issues an addendum with a new due date", async () => {
    render(<SourcingExtrasPanel event={event()} onChanged={() => {}} />);
    await userEvent.type(await screen.findByLabelText("Answer to question 3"), "Ra 1.6");
    await userEvent.click(screen.getByRole("button", { name: "Answer" }));
    await waitFor(() => expect(procurement.answerSourcingQuestion).toHaveBeenCalledWith("SRC-000001", 3, { answer: "Ra 1.6" }));
    await userEvent.type(screen.getByLabelText("Addendum text"), "Revision C");
    await userEvent.click(screen.getByRole("button", { name: "Issue addendum" }));
    await waitFor(() => expect(procurement.addSourcingAddendum).toHaveBeenCalledWith("SRC-000001", { text: "Revision C" }));
  });

  it("asks for a better offer only while the bids are under review", async () => {
    const { rerender } = render(<SourcingExtrasPanel event={event()} onChanged={() => {}} />);
    await screen.findByText("files/d.pdf");
    expect(screen.queryByRole("button", { name: "Ask for a better offer" })).not.toBeInTheDocument();
    rerender(<SourcingExtrasPanel event={event({ status: "UNDER_REVIEW" })} onChanged={() => {}} />);
    await userEvent.type(await screen.findByLabelText("What to ask for in the new round"), "Sharpen your price");
    await userEvent.type(screen.getByLabelText("New round due date"), "2999-12-31T10:00");
    await userEvent.click(screen.getByRole("button", { name: "Ask for a better offer" }));
    await waitFor(() => expect(procurement.startSourcingRound).toHaveBeenCalled());
    expect(procurement.startSourcingRound.mock.calls[0][1].note).toBe("Sharpen your price");
  });

  it("splits an approved award between vendors with the reasons", async () => {
    const onChanged = vi.fn();
    render(<SourcingExtrasPanel event={event({ status: "APPROVED" })} onChanged={onChanged} />);
    await userEvent.type(await screen.findByLabelText("Award reason"), "Cheaper per item");
    await userEvent.click(screen.getByRole("button", { name: "Split the award" }));
    await userEvent.selectOptions(screen.getByLabelText("Vendor for row 1"), "V1");
    await userEvent.selectOptions(screen.getByLabelText("Vendor for row 2"), "V2");
    await userEvent.click(screen.getByRole("button", { name: "Award the split" }));
    await waitFor(() => expect(procurement.awardSourcing).toHaveBeenCalledWith("SRC-000001", {
      reason: "Cheaper per item", terms: "",
      splits: [{ item: "PS-A", vendor: "V1", quantity: 10, reason: "" }, { item: "PS-B", vendor: "V2", quantity: 20, reason: "" }],
    }));
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
  });
});
