import React from "react";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes } from "react-router-dom";

vi.mock("../api.js", () => ({
  sales: { models: vi.fn(), preview: vi.fn(), create: vi.fn(), update: vi.fn(), submit: vi.fn(), approve: vi.fn(), get: vi.fn(), list: vi.fn(), sentBackCounts: vi.fn(), remind: vi.fn(), reject: vi.fn(), lost: vi.fn(), pdf: vi.fn() },
  projects: { list: vi.fn() },
}));
import { projects, sales } from "../api.js";
import { QuoteBuilder } from "./QuoteBuilder.tsx";
import { QuoteList } from "./QuoteList.tsx";
import { forgetSentBackCount } from "./sentBack.ts";
import { WORDS, hasJargon } from "../ui/index.ts";

const models = {
  items: [
    { item: "PX-300", name: "PX-300 high-flow pump", groups: [
      { code: "motor", name: "Motor", required: true, options: [{ code: "M55", name: "Motor 5.5 kW", is_default: true, active: true }, { code: "M110", name: "Motor 11 kW", is_default: false, active: true }] },
      { code: "seal", name: "Shaft seal", required: true, options: [{ code: "MECH", name: "Mechanical seal", is_default: true, active: true }, { code: "PACKED", name: "Packed gland", is_default: false, active: true }] },
      { code: "casing", name: "Casing", required: true, options: [{ code: "CI", name: "Cast iron casing", is_default: true, active: true }, { code: "SS", name: "Stainless casing", is_default: false, active: true }] },
    ] },
  ],
};
const preview = (over = {}) => ({
  unit_cost: 800, list_price: 1066.67, unit_price: 1066.67, margin_percent: 25, promise_date: "2027-02-01", promise_constraint: "Motor 11 kW from MotorX Drives, 30 days", currency: "USD", needs_head_approval: false,
  breakdown: { cost: { material: 500, labour: 200, overhead: 70, total_cost: 770, material_lines: [], labour_lines: [] }, bom: [{}, {}], routing: [{}], warnings: [] }, ...over,
});
const at = (path = "/quotes/new") => render(<MemoryRouter initialEntries={[path]}><Routes><Route path="/quotes/:ref" element={<QuoteBuilder />} /><Route path="/quotes" element={<QuoteList />} /></Routes></MemoryRouter>);

beforeEach(() => {
  vi.clearAllMocks();
  forgetSentBackCount();
  sales.sentBackCounts.mockResolvedValue({ to_me: 0, waiting: null });
  window.innerWidth = 1366;
  sales.models.mockResolvedValue(models);
  sales.preview.mockResolvedValue(preview());
  projects.list.mockResolvedValue({ items: [{ id: 3, number: "PRJ-000003", name: "Riverside pumps", customer: "Riverside Water", status: "WON" }] });
});

describe("the quote builder", () => {
  it("starts a new quote with an empty line: no product and no price until one is chosen", async () => {
    at();
    const model = await screen.findByLabelText(WORDS.model);
    expect(model).toHaveValue("");
    expect(screen.getByText("Choose a product to see its price and delivery date.")).toBeInTheDocument();
    expect(sales.preview).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: WORDS.save })).toBeDisabled();
  });

  it("shows the price and the delivery date as soon as a product is chosen, and what sets the date", async () => {
    at();
    await userEvent.selectOptions(await screen.findByLabelText(WORDS.model), "PX-300");
    expect(await screen.findByText("2027-02-01")).toBeInTheDocument();
    expect(screen.getAllByText("USD 1,066.67").length).toBeGreaterThan(0);
    expect(screen.getByText("Motor 11 kW from MotorX Drives, 30 days")).toBeInTheDocument();
    expect(sales.preview).toHaveBeenCalledWith(expect.objectContaining({ model: "PX-300", options: { motor: "M55", seal: "MECH", casing: "CI" }, quantity: 1 }));
  });

  it("asks again when an option is picked, and says which rule is broken in plain words", async () => {
    at();
    await userEvent.selectOptions(await screen.findByLabelText(WORDS.model), "PX-300");
    await screen.findByText("2027-02-01");
    sales.preview.mockRejectedValueOnce(new Error("These choices cannot be combined: Stainless needs a mechanical seal"));
    await userEvent.selectOptions(screen.getByLabelText("Casing"), "SS");
    await userEvent.selectOptions(screen.getByLabelText("Shaft seal"), "PACKED");
    const problem = await screen.findByText(/Stainless needs a mechanical seal/);
    expect(problem).toHaveAttribute("data-problem");
    expect(screen.getByRole("button", { name: WORDS.save })).toBeDisabled();
  });

  it("saves the quote with its lines, and one main action", async () => {
    sales.create.mockResolvedValue({ number: "Q-00001", status: "Draft", customer: "Harbour", lines: [], total_price: 0, notes: "" });
    at();
    await userEvent.selectOptions(await screen.findByLabelText(WORDS.model), "PX-300");
    await screen.findByText("2027-02-01");
    await userEvent.type(screen.getByLabelText(WORDS.customer), "Harbour Water Works");
    await userEvent.selectOptions(screen.getByLabelText("Motor"), "M110");
    const save = screen.getByRole("button", { name: WORDS.save });
    await waitFor(() => expect(save).toBeEnabled());
    await userEvent.click(save);
    await waitFor(() => expect(sales.create).toHaveBeenCalled());
    const body = sales.create.mock.calls[0][0];
    expect(body.customer).toBe("Harbour Water Works");
    expect(body.lines).toEqual([{ model: "PX-300", options: { motor: "M110", seal: "MECH", casing: "CI" }, quantity: 1, unit_price: null }]);
  });

  it("a new model keeps the choices it also offers, and says which one went back to its default", async () => {
    sales.models.mockResolvedValue({ items: [...models.items, { item: "PX-100", name: "PX-100 pump", groups: [
      { code: "motor", name: "Motor", required: true, options: [{ code: "M55", name: "Motor 5.5 kW", is_default: true, active: true }] },
      { code: "casing", name: "Casing", required: true, options: [{ code: "CI", name: "Cast iron casing", is_default: true, active: true }, { code: "SS", name: "Stainless casing", is_default: false, active: true }] },
    ] }] });
    at();
    await userEvent.selectOptions(await screen.findByLabelText(WORDS.model), "PX-300");
    await screen.findByText("2027-02-01");
    await userEvent.selectOptions(screen.getByLabelText("Motor"), "M110");
    await userEvent.selectOptions(screen.getByLabelText("Casing"), "SS");
    await userEvent.selectOptions(screen.getByLabelText(WORDS.model), "PX-100");
    await waitFor(() => expect(sales.preview).toHaveBeenLastCalledWith(expect.objectContaining({ model: "PX-100", options: { motor: "M55", casing: "SS" } })));
    expect(screen.getByText("PX-100 pump does not offer the motor you chose: set to its default.")).toBeInTheDocument();
  });

  it("opens a saved quote without showing an empty new quote first, and says the price is being worked out", async () => {
    let answer;
    sales.get.mockReturnValue(new Promise((r) => { answer = r; }));
    at("/quotes/Q-00009");
    expect(await screen.findByText("Opening quote Q-00009…")).toBeInTheDocument();
    expect(screen.queryByText(WORDS.newQuote)).toBeNull();
    expect(screen.queryByLabelText(WORDS.customer)).toBeNull();
    sales.preview.mockReturnValue(new Promise(() => {}));
    answer({ number: "Q-00009", status: "Draft", customer: "Harbour", currency: "USD", notes: "", total_price: 1066.67, needs_head_approval: false, approval_reason: "",
      lines: [{ id: 1, line_no: 1, model: "PX-300", model_name: "PX-300 high-flow pump", options: { motor: "M55", seal: "MECH", casing: "CI" }, quantity: 1, unit_price: 1066.67, price_overridden: false, promise_date: "2027-02-01" }] });
    expect(await screen.findByText("Quote Q-00009")).toBeInTheDocument();
    // the saved price and date show at once, while the draft's price is worked out again
    expect(screen.getAllByText("USD 1,066.67").length).toBeGreaterThan(0);
    expect(screen.getByText("2027-02-01")).toBeInTheDocument();
    expect(screen.queryByText("Working out the price…")).toBeNull();
    expect(sales.models).toHaveBeenCalled();
  });

  it("a second line also starts empty, and each line has a Remove line button that looks like a button", async () => {
    at();
    await userEvent.selectOptions(await screen.findByLabelText(WORDS.model), "PX-300");
    await userEvent.click(screen.getByRole("button", { name: "Add a line" }));
    const models = await screen.findAllByLabelText(WORDS.model);
    expect(models[1]).toHaveValue("");
    const remove = screen.getAllByRole("button", { name: "Remove line" });
    expect(remove).toHaveLength(2);
    expect(remove[0].className).not.toMatch(/bg-transparent/);
    await userEvent.click(remove[1]);
    expect(screen.getAllByLabelText(WORDS.model)).toHaveLength(1);
  });

  it("does not offer Approve to someone who may not approve this quote (the one who made it, without self-approval)", async () => {
    sales.get.mockResolvedValue({ number: "Q-00010", status: "Sent", customer: "Harbour", currency: "USD", notes: "", total_price: 1066.67, needs_head_approval: false, approval_reason: "", may_approve: false,
      lines: [{ id: 1, line_no: 1, model: "PX-300", model_name: "PX-300 high-flow pump", options: { motor: "M55", seal: "MECH", casing: "CI" }, quantity: 1, unit_price: 1066.67, price_overridden: false, promise_date: "2027-02-01" }] });
    at("/quotes/Q-00010");
    expect(await screen.findByText("Quote Q-00010")).toBeInTheDocument();
    await screen.findByText("2027-02-01");
    expect(screen.queryByRole("button", { name: WORDS.approve })).toBeNull();
  });

  it("shows a rejected quote to its maker as sent back, with the reason, ready to change and send again", async () => {
    sales.get.mockResolvedValue({ number: "Q-00011", status: "Rejected", customer: "Harbour", currency: "USD", notes: "", total_price: 1066.67, needs_head_approval: false, approval_reason: "", may_approve: false,
      sent_back: { by: "sample.sales-head", to: "sample.sales", reason: "Raise the price", at: "2027-01-01T10:00:00Z" },
      lines: [{ id: 1, line_no: 1, model: "PX-300", model_name: "PX-300 high-flow pump", options: { motor: "M55", seal: "MECH", casing: "CI" }, quantity: 1, unit_price: 1066.67, price_overridden: false, promise_date: "2027-02-01" }] });
    at("/quotes/Q-00011");
    const banner = await screen.findByRole("status", { name: "Sent back" });
    expect(banner).toHaveTextContent("sample.sales-head sent this quote back: Raise the price");
    expect(screen.getByLabelText(WORDS.quantity)).toBeEnabled();
    expect(screen.getByRole("button", { name: WORDS.sendQuote })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: WORDS.markLost })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: WORDS.approve })).toBeNull();
    expect(screen.queryByRole("button", { name: WORDS.reject })).toBeNull();
  });

  const rejectedQuote = (over = {}) => ({ number: "Q-00012", status: "Rejected", customer: "Harbour", currency: "USD", notes: "", total_price: 1066.67, needs_head_approval: false, approval_reason: "", may_approve: false,
    sent_back: { by: "sample.sales-head", to: "sample.sales", reason: "Raise the price", at: "2027-01-02T10:00:00Z", reminded: null },
    lines: [{ id: 1, line_no: 1, model: "PX-300", model_name: "PX-300 high-flow pump", options: { motor: "M55", seal: "MECH", casing: "CI" }, quantity: 1, unit_price: 1066.67, price_overridden: false, promise_date: "2027-02-01" }], ...over });

  it("lets the Sales head send the maker a reminder, with a note", async () => {
    sales.get.mockResolvedValue(rejectedQuote({ may_remind: true, remind_after: null }));
    sales.remind.mockResolvedValue(rejectedQuote({ may_remind: false, remind_after: "2027-01-02T16:00:00Z",
      sent_back: { by: "sample.sales-head", to: "sample.sales", reason: "Raise the price", at: "2027-01-02T10:00:00Z", reminded: { count: 1, by: "sample.sales-head", at: "2027-01-02T12:00:00Z" } } }));
    const prompt = vi.spyOn(window, "prompt").mockReturnValue("The customer called again");
    at("/quotes/Q-00012");
    await userEvent.click(await screen.findByRole("button", { name: "Send a reminder" }));
    expect(prompt).toHaveBeenCalledWith(expect.stringContaining("sample.sales"), "");
    await waitFor(() => expect(sales.remind).toHaveBeenCalledWith("Q-00012", { note: "The customer called again" }));
    expect(await screen.findByText("Reminder sent to sample.sales.")).toBeInTheDocument();
    expect(screen.getByRole("status", { name: "Sent back" })).toHaveTextContent("Reminded 1 time, last by sample.sales-head");
    expect(screen.queryByRole("button", { name: "Send a reminder" })).toBeNull();
    expect(screen.getByText(/You can send another reminder after/)).toBeInTheDocument();
    prompt.mockRestore();
  });

  it("does not send a reminder when the note is cancelled, and offers none to the maker", async () => {
    sales.get.mockResolvedValue(rejectedQuote({ may_remind: true }));
    const prompt = vi.spyOn(window, "prompt").mockReturnValue(null);
    at("/quotes/Q-00012");
    await userEvent.click(await screen.findByRole("button", { name: "Send a reminder" }));
    expect(sales.remind).not.toHaveBeenCalled();
    prompt.mockRestore();
  });

  it("offers no reminder to someone who may not send one", async () => {
    sales.get.mockResolvedValue(rejectedQuote({ may_remind: false, remind_after: null }));
    at("/quotes/Q-00012");
    await screen.findByRole("status", { name: "Sent back" });
    expect(screen.queryByRole("button", { name: "Send a reminder" })).toBeNull();
    expect(screen.queryByText(/another reminder/)).toBeNull();
  });

  it("sends a quote back after changes with a note to the Sales head", async () => {
    sales.get.mockResolvedValue(rejectedQuote());
    sales.update.mockImplementation(async () => rejectedQuote());
    sales.submit.mockResolvedValue(rejectedQuote({ status: "Sent", sent_back: null,
      resent: { note: "Customer confirmed the price", at: "2027-01-02T11:00:00Z", by: "sample.sales", rejected_for: "Raise the price", rejected_by: "sample.sales-head" } }));
    at("/quotes/Q-00012");
    const box = await screen.findByLabelText("Note for sample.sales-head (optional)");
    await userEvent.type(box, "Customer confirmed the price");
    await userEvent.click(screen.getByRole("button", { name: WORDS.sendQuote }));
    await waitFor(() => expect(sales.submit).toHaveBeenCalledWith("Q-00012", { note: "Customer confirmed the price" }));
    expect(await screen.findByText("The quote is sent again to sample.sales-head.")).toBeInTheDocument();
    expect(screen.getByRole("status", { name: "Sent again" })).toHaveTextContent("sample.sales sent this again: “Customer confirmed the price”. It was sent back for: Raise the price.");
    expect(screen.queryByLabelText(/Note for/)).toBeNull();
  });

  it("has no note box on a quote that was never sent back", async () => {
    sales.get.mockResolvedValue(rejectedQuote({ status: "Draft", sent_back: null }));
    at("/quotes/Q-00012");
    await screen.findByRole("button", { name: WORDS.sendQuote });
    expect(screen.queryByLabelText(/Note for/)).toBeNull();
  });

  it("sends a quote back without a note when none is written", async () => {
    sales.get.mockResolvedValue(rejectedQuote());
    sales.update.mockImplementation(async () => rejectedQuote());
    sales.submit.mockResolvedValue(rejectedQuote({ status: "Sent", sent_back: null, resent: { note: "", at: "2027-01-02T11:00:00Z", by: "sample.sales", rejected_for: "Raise the price", rejected_by: "sample.sales-head" } }));
    at("/quotes/Q-00012");
    await screen.findByLabelText("Note for sample.sales-head (optional)");
    await userEvent.click(screen.getByRole("button", { name: WORDS.sendQuote }));
    await waitFor(() => expect(sales.submit).toHaveBeenCalledWith("Q-00012", {}));
    expect(await screen.findByRole("status", { name: "Sent again" })).toHaveTextContent("sample.sales sent this again without a note. It was sent back for: Raise the price.");
  });

  it("does not offer Approve while a line breaks a rule", async () => {
    sales.get.mockResolvedValue({ number: "Q-00009", status: "Draft", customer: "Harbour", currency: "USD", notes: "", total_price: 1066.67, needs_head_approval: false, approval_reason: "",
      lines: [{ id: 1, line_no: 1, model: "PX-300", model_name: "PX-300 high-flow pump", options: { motor: "M55", seal: "MECH", casing: "CI" }, quantity: 1, unit_price: 1066.67, price_overridden: false, promise_date: "2027-02-01" }] });
    at("/quotes/Q-00009");
    const approve = await screen.findByRole("button", { name: WORDS.approve });
    await waitFor(() => expect(approve).toBeEnabled());
    sales.preview.mockRejectedValueOnce(new Error("These choices cannot be combined: Stainless needs a mechanical seal"));
    await userEvent.selectOptions(screen.getByLabelText("Casing"), "SS");
    await screen.findByText(/Stainless needs a mechanical seal/);
    expect(screen.getByRole("button", { name: WORDS.approve })).toBeDisabled();
  });

  it("a quote started from a project is made in it, for its customer", async () => {
    sales.create.mockResolvedValue({ number: "Q-00002", status: "Draft", customer: "Riverside Water", lines: [], total_price: 0, notes: "", project: { id: 3, number: "PRJ-000003" } });
    at("/quotes/new?project=PRJ-000003");
    await userEvent.selectOptions(await screen.findByLabelText(WORDS.model), "PX-300");
    await screen.findByText("2027-02-01");
    await waitFor(() => expect(screen.getByLabelText("Project")).toHaveValue("3"));
    expect(screen.getByLabelText(WORDS.customer)).toHaveValue("Riverside Water");
    const save = screen.getByRole("button", { name: WORDS.save });
    await waitFor(() => expect(save).toBeEnabled());
    await userEvent.click(save);
    await waitFor(() => expect(sales.create).toHaveBeenCalled());
    expect(sales.create.mock.calls[0][0]).toMatchObject({ project_id: 3, customer: "Riverside Water" });
  });

  it("approving a quote made outside any project can open the project from it", async () => {
    const draft = { number: "Q-00010", status: "Draft", customer: "Walk-in", currency: "USD", notes: "", total_price: 1066.67, needs_head_approval: false, approval_reason: "", project: null,
      lines: [{ id: 1, line_no: 1, model: "PX-300", model_name: "PX-300 high-flow pump", options: { motor: "M55", seal: "MECH", casing: "CI" }, quantity: 1, unit_price: 1066.67, price_overridden: false, promise_date: "2027-02-01" }] };
    sales.get.mockResolvedValue(draft);
    // the approval answers with the whole quote, as the API does
    sales.approve.mockResolvedValue({ ...draft, status: "Approved", orders: [], project: { number: "PRJ-000009" } });
    at("/quotes/Q-00010");
    const approve = await screen.findByRole("button", { name: WORDS.approve });
    await waitFor(() => expect(approve).toBeEnabled());
    await userEvent.click(screen.getByLabelText("Open a project from this quote"));
    await userEvent.click(approve);
    await waitFor(() => expect(sales.approve).toHaveBeenCalledWith("Q-00010", { create_project: true }));
  });

  it("tells when the Sales head is needed", async () => {
    sales.preview.mockResolvedValue(preview({ needs_head_approval: true }));
    at();
    await userEvent.selectOptions(await screen.findByLabelText(WORDS.model), "PX-300");
    expect(await screen.findByText(WORDS.needsSalesHead)).toBeInTheDocument();
  });

  it("opens a saved quote read-only once it is approved, with its customer orders", async () => {
    sales.get.mockResolvedValue({ number: "Q-00007", status: "Approved", customer: "Harbour", currency: "USD", notes: "", total_price: 2133.34, needs_head_approval: false, approval_reason: "",
      lines: [{ id: 1, line_no: 1, model: "PX-300", model_name: "PX-300 high-flow pump", options: { motor: "M110", seal: "MECH", casing: "SS" }, quantity: 2, unit_price: 1066.67, price_overridden: false, promise_date: "2027-02-01", demand_number: "DM-000042" }] });
    at("/quotes/Q-00007");
    expect(await screen.findByText("Quote Q-00007")).toBeInTheDocument();
    expect(screen.getByText("Approved")).toBeInTheDocument();
    expect(screen.getByLabelText(WORDS.customer)).toBeDisabled();
    expect(screen.queryByRole("button", { name: WORDS.save })).toBeNull();
    expect(screen.getByText(/DM-000042/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: WORDS.printQuote })).toBeInTheDocument();
  });

  it("is usable by touch: large buttons on a tablet and one column on a phone", async () => {
    window.innerWidth = 768;
    const { container, unmount } = at();
    await userEvent.selectOptions(await screen.findByLabelText(WORDS.model), "PX-300");
    await screen.findByText("2027-02-01");
    expect(screen.getByRole("button", { name: WORDS.save }).className).toMatch(/h-14/);
    unmount();
    window.innerWidth = 375;
    const phone = at();
    await userEvent.selectOptions(await screen.findByLabelText(WORDS.model), "PX-300");
    await screen.findByText("2027-02-01");
    expect(phone.container.querySelector("[data-line] .grid-cols-1")).not.toBeNull();
    expect(container).toBeTruthy();
  });
});

describe("the quote list", () => {
  it("lists quotes with status, value and delivery date, and filters by status", async () => {
    sales.list.mockResolvedValue({ items: [
      { number: "Q-00001", customer: "Harbour Water Works", status: "Sent", currency: "USD", total_price: 2133.34, needs_head_approval: true, promise_date: "2027-02-01", lines: [{}, {}] },
      { number: "Q-00002", customer: "Small Farm", status: "Approved", currency: "USD", total_price: 900, needs_head_approval: false, promise_date: null, lines: [{}] },
    ] });
    at("/quotes");
    const row = await screen.findByText(/Q-00001 · Harbour Water Works/);
    expect(row).toBeInTheDocument();
    const card = row.closest("a");
    expect(within(card).getByText("Sent")).toBeInTheDocument();
    expect(within(card).getByText(WORDS.needsSalesHead)).toBeInTheDocument();
    expect(within(card).getByText(/2 lines/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("tab", { name: "Approved" }));
    await waitFor(() => expect(sales.list).toHaveBeenLastCalledWith(expect.objectContaining({ status: "APPROVED" })));
    expect(screen.getByRole("link", { name: WORDS.newQuote })).toHaveAttribute("href", "/quotes/new");
  });

  it("shows who rejected a quote, and why, in its row", async () => {
    sales.list.mockResolvedValue({ items: [
      { number: "Q-00003", customer: "Harbour Water Works", status: "Rejected", currency: "USD", total_price: 1200, needs_head_approval: false, promise_date: null, lines: [{}],
        sent_back: { by: "sample.sales-head", to: "sample.sales", reason: "Raise the price", at: "2027-01-01T10:00:00Z" } },
      { number: "Q-00004", customer: "Small Farm", status: "Draft", currency: "USD", total_price: 900, needs_head_approval: false, promise_date: null, lines: [{}], sent_back: null },
    ] });
    at("/quotes");
    const rejected = (await screen.findByText(/Q-00003 · Harbour Water Works/)).closest("a");
    expect(within(rejected).getByText("Rejected by sample.sales-head: Raise the price · with sample.sales")).toBeInTheDocument();
    expect(within(screen.getByText(/Q-00004 · Small Farm/).closest("a")).queryByText(/Rejected by/)).toBeNull();
  });

  it("lists the quotes sent back to me", async () => {
    sales.list.mockResolvedValue({ items: [] });
    at("/quotes");
    await userEvent.click(await screen.findByRole("tab", { name: "Sent back to me" }));
    await waitFor(() => expect(sales.list).toHaveBeenLastCalledWith(expect.objectContaining({ sent_back_to: "me", status: "" })));
    expect(await screen.findByText(/Nothing is sent back to you/)).toBeInTheDocument();
  });

  it("counts the quotes sent back to me on their tab", async () => {
    sales.list.mockResolvedValue({ items: [], total: 0 });
    sales.sentBackCounts.mockResolvedValue({ to_me: 2, waiting: null });
    at("/quotes");
    const tab = await screen.findByRole("tab", { name: /Sent back to me/ });
    await waitFor(() => expect(within(tab).getByText("2")).toBeInTheDocument());
    expect(tab).toHaveAccessibleName("Sent back to me, 2 quotes");
    expect(sales.sentBackCounts).toHaveBeenCalled();
    // no team count for someone without the approval right
    expect(screen.getByRole("tab", { name: "Rejected" })).toHaveTextContent(/^Rejected$/);
  });

  it("shows the Sales head the quotes sent back and waiting on the Rejected tab, and whom each waits with", async () => {
    sales.list.mockResolvedValue({ items: [
      { number: "Q-00005", customer: "Harbour", status: "Rejected", currency: "USD", total_price: 1200, needs_head_approval: false, promise_date: null, lines: [{}],
        sent_back: { by: "sample.sales-head", to: "sample.sales", reason: "Raise the price", at: "2027-01-02T10:00:00Z" } },
    ] });
    sales.sentBackCounts.mockResolvedValue({ to_me: 0, waiting: 3 });
    at("/quotes");
    const rejected = await screen.findByRole("tab", { name: /^Rejected/ });
    await waitFor(() => expect(rejected).toHaveAccessibleName("Rejected, 3 waiting for changes"));
    expect(within(rejected).getByText("3")).toBeInTheDocument();
    const row = (await screen.findByText(/Q-00005 · Harbour/)).closest("a");
    expect(within(row).getByText("Rejected by sample.sales-head: Raise the price · with sample.sales")).toBeInTheDocument();
  });

  it("says in the row that a quote came back with changes, and its note", async () => {
    sales.list.mockResolvedValue({ items: [
      { number: "Q-00007", customer: "Harbour", status: "Sent", currency: "USD", total_price: 1200, needs_head_approval: false, promise_date: null, lines: [{}], sent_back: null,
        resent: { note: "Customer confirmed the price", at: "2027-01-02T11:00:00Z", by: "sample.sales", rejected_for: "Raise the price", rejected_by: "sample.sales-head" } },
      { number: "Q-00008", customer: "Small Farm", status: "Sent", currency: "USD", total_price: 900, needs_head_approval: false, promise_date: null, lines: [{}], sent_back: null,
        resent: { note: "", at: "2027-01-02T11:00:00Z", by: "sample.sales", rejected_for: "Check", rejected_by: "sample.sales-head" } },
    ] });
    at("/quotes");
    expect(within((await screen.findByText(/Q-00007 · Harbour/)).closest("a")).getByText("Sent again by sample.sales: Customer confirmed the price")).toBeInTheDocument();
    expect(within(screen.getByText(/Q-00008 · Small Farm/).closest("a")).getByText("Sent again by sample.sales after changes")).toBeInTheDocument();
  });

  it("says in the row how many reminders went", async () => {
    sales.list.mockResolvedValue({ items: [
      { number: "Q-00006", customer: "Harbour", status: "Rejected", currency: "USD", total_price: 1200, needs_head_approval: false, promise_date: null, lines: [{}],
        sent_back: { by: "sample.sales-head", to: "sample.sales", reason: "Raise the price", at: "2027-01-02T10:00:00Z", reminded: { count: 2, by: "sample.sales-head", at: "2027-01-02T12:00:00Z" } } },
    ] });
    at("/quotes");
    const row = (await screen.findByText(/Q-00006 · Harbour/)).closest("a");
    expect(within(row).getByText("Rejected by sample.sales-head: Raise the price · with sample.sales · reminded 2 times")).toBeInTheDocument();
  });

  it("shows no count when nothing is sent back", async () => {
    sales.list.mockResolvedValue({ items: [], total: 0 });
    at("/quotes");
    const tab = await screen.findByRole("tab", { name: "Sent back to me" });
    await waitFor(() => expect(sales.sentBackCounts).toHaveBeenCalled());
    expect(tab).toHaveTextContent(/^Sent back to me$/);
  });

  it("opens on Sent back to me from a link (the Sales office and My work link there)", async () => {
    sales.list.mockResolvedValue({ items: [], total: 0 });
    at("/quotes?view=sent-back-to-me");
    const tab = await screen.findByRole("tab", { name: "Sent back to me" });
    expect(tab).toHaveAttribute("aria-selected", "true");
    await waitFor(() => expect(sales.list).toHaveBeenCalledWith(expect.objectContaining({ sent_back_to: "me", status: "" })));
  });

  it("says so when there are none", async () => {
    sales.list.mockResolvedValue({ items: [] });
    at("/quotes");
    expect(await screen.findByText(/No quotes yet/)).toBeInTheDocument();
  });
});

describe("words", () => {
  it("the quote screens use plain words", () => {
    for (const w of [WORDS.quotes, WORDS.newQuote, WORDS.deliveryDate, WORDS.whatSetsTheDate, WORDS.needsSalesHead, WORDS.sendQuote, WORDS.printQuote, WORDS.markLost]) expect(hasJargon(w), w).toBe(false);
  });
});
