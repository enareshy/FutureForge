import React from "react";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../api.js", () => ({
  mes: { myWork: vi.fn(), start: vi.fn(), record: vi.fn(), end: vi.fn(), pause: vi.fn(), resume: vi.fn(), consume: vi.fn(), measure: vi.fn(), sign: vi.fn(), raiseNonConformance: vi.fn(), completeStep: vi.fn(), stepNotDone: vi.fn() },
}));

vi.mock("../live/useLive.ts", () => ({ useLive: vi.fn(), useFloorLive: vi.fn() }));
import { mes } from "../api.js";
import ShopFloorPage from "./ShopFloorPage.jsx";

const make = (over = {}) => ({
  work_order: "WO-000001",
  work_order_id: 1,
  operation_id: 11,
  operation: "OP10",
  operation_name: "Turn",
  quantity: 10,
  uom: "EA",
  planned_duration: "1h 10m",
  planned_start: "2031-03-15T05:00:00Z",
  work_centre: { code: "C1", name: "Cell 1" },
  machines_and_tools: [{ code: "CNC-1", name: "CNC lathe", type: "MACHINE" }],
  raw_material: [{ find_number: "10", item: "NUT-M8", type: "part", per_unit: 2, required: 20, uom: "EA" }],
  instructions: { text: "Clamp the blank, turn to 62 mm.", description: "", inspection_required: false },
  balance: { received: 10, available: 10 },
  ready: true,
  blockers: [],
  open_execution: null,
  activity_kind: null,
  produces: null,
  characteristics: [],
  ...over,
});
const running = (over = {}) => ({ id: 77, started_at: "2031-03-15T05:00:00Z", paused: false, paused_minutes: 0, run_minutes: 30, machine_counts: null, ...over });
const loaded = (...items) => mes.myWork.mockResolvedValue({ operator: { username: "asha" }, items, total: items.length });
const open = async (user, title) => {
  await user.click(await screen.findByRole("button", { name: new RegExp(title) }));
};

beforeEach(() => {
  vi.clearAllMocks();
  mes.start.mockResolvedValue({});
  mes.pause.mockResolvedValue({});
  mes.resume.mockResolvedValue({});
  mes.consume.mockResolvedValue({ item_number: "NUT-M8", lot_number: "RCV-1", quantity: 6 });
  mes.measure.mockResolvedValue({ conforming: true });
});

describe("ShopFloorPage: the list", () => {
  it("shows the operator's operations with where each stands", async () => {
    loaded(make(), make({ operation: "OP20", operation_name: "Finish", ready: false, blockers: ["machine CNC-1: 0 of 1 assigned"] }), make({ operation: "OP30", operation_name: "Pack", open_execution: running() }));
    render(<ShopFloorPage />);
    const list = await screen.findByRole("list", { name: "Your operations" });
    const cards = within(list).getAllByRole("button");
    expect(cards).toHaveLength(3);
    expect(within(cards[0]).getByText("Ready to start")).toBeInTheDocument();
    expect(within(cards[1]).getByText("Not ready")).toBeInTheDocument();
    expect(within(cards[2]).getByText("Running")).toBeInTheDocument();
  });

  it("says so when nothing is assigned", async () => {
    loaded();
    render(<ShopFloorPage />);
    expect(await screen.findByText("Nothing assigned to you")).toBeInTheDocument();
  });

  it("shows a failure once, with a way to try again", async () => {
    mes.myWork.mockRejectedValueOnce(Object.assign(new Error("down"), { status: 500, method: "GET" }));
    render(<ShopFloorPage />);
    expect(await screen.findByRole("alert")).toBeInTheDocument();
  });

  it("opens the operation that is already running by itself", async () => {
    loaded(make(), make({ operation: "OP30", operation_name: "Pack", open_execution: running() }));
    render(<ShopFloorPage />);
    expect(await screen.findByRole("article", { name: "WO-000001 OP30" })).toBeInTheDocument();
  });
});

describe("ShopFloorPage: starting", () => {
  it("shows what to do, then starts the operation", async () => {
    loaded(make());
    const user = userEvent.setup();
    render(<ShopFloorPage />);
    await open(user, "OP10");
    const panel = screen.getByRole("article", { name: "WO-000001 OP10" });
    expect(within(panel).getByText("Clamp the blank, turn to 62 mm.")).toBeInTheDocument();
    expect(within(panel).getByText(/NUT-M8: 20 EA/)).toBeInTheDocument();
    expect(within(panel).getByText(/CNC lathe/)).toBeInTheDocument();
    await user.click(within(panel).getByRole("button", { name: "Start" }));
    expect(mes.start).toHaveBeenCalledWith("WO-000001", "OP10", {});
    await waitFor(() => expect(mes.myWork).toHaveBeenCalledTimes(2)); // the list is reloaded
  });

  it("names what blocks an operation, and a start then needs a supervisor's reason", async () => {
    loaded(make({ ready: false, blockers: ["you are not assigned to this operation", "tool T1: 0 of 1 assigned"] }));
    const user = userEvent.setup();
    render(<ShopFloorPage />);
    await open(user, "OP10");
    const panel = screen.getByRole("article", { name: "WO-000001 OP10" });
    expect(within(panel).getByText("tool T1: 0 of 1 assigned")).toBeInTheDocument();
    const start = within(panel).getByRole("button", { name: "Start" });
    expect(start).toBeDisabled();
    await user.type(within(panel).getByLabelText(/A supervisor can start it anyway/), "Covering the shift");
    await user.click(start);
    expect(mes.start).toHaveBeenCalledWith("WO-000001", "OP10", { override_reason: "Covering the shift" });
  });

  it("shows the server's refusal and records nothing", async () => {
    mes.start.mockRejectedValueOnce(Object.assign(new Error("You already have an open execution; end it before starting another"), { status: 409, method: "POST" }));
    loaded(make());
    const user = userEvent.setup();
    render(<ShopFloorPage />);
    await open(user, "OP10");
    await user.click(screen.getByRole("button", { name: "Start" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/already have an open execution/);
  });
});

describe("ShopFloorPage: while running", () => {
  it("pauses with a reason and resumes", async () => {
    loaded(make({ open_execution: running() }));
    const user = userEvent.setup();
    render(<ShopFloorPage />);
    const panel = await screen.findByRole("article", { name: "WO-000001 OP10" });
    await user.selectOptions(within(panel).getByLabelText("Pause for"), "WAITING_MATERIAL");
    const pause = within(panel).getByRole("button", { name: "Pause" });
    expect(pause).toBeDisabled(); // this kind needs a reason
    await user.type(within(panel).getByLabelText("Reason"), "Bar stock not here");
    await user.click(pause);
    expect(mes.pause).toHaveBeenCalledWith(77, { kind: "WAITING_MATERIAL", reason: "Bar stock not here" });
  });

  it("offers Resume, and nothing else to do, while paused", async () => {
    loaded(make({ open_execution: running({ paused: true }) }));
    const user = userEvent.setup();
    render(<ShopFloorPage />);
    const panel = await screen.findByRole("article", { name: "WO-000001 OP10" });
    expect(within(panel).queryByRole("button", { name: "End operation" })).not.toBeInTheDocument();
    await user.click(within(panel).getByRole("button", { name: "Resume" }));
    expect(mes.resume).toHaveBeenCalledWith(77);
  });

  it("records the lot used", async () => {
    loaded(make({ open_execution: running() }));
    const user = userEvent.setup();
    render(<ShopFloorPage />);
    const section = await screen.findByRole("region", { name: "Record material used" });
    await user.type(within(section).getByLabelText("Lot number"), "RCV-1");
    await user.type(within(section).getByLabelText("Quantity"), "6");
    await user.click(within(section).getByRole("button", { name: "Record material" }));
    expect(mes.consume).toHaveBeenCalledWith(77, { item: "NUT-M8", lot_number: "RCV-1", quantity: 6 });
    expect(await within(section).findByText(/NUT-M8 lot RCV-1 × 6/)).toBeInTheDocument();
  });

  it("records a measurement and says whether it is within the limits", async () => {
    mes.measure.mockResolvedValue({ conforming: false });
    loaded(make({ open_execution: running(), characteristics: [{ id: 1, ref: "DIM-1", description: "Bore", min: 9.9, max: 10.1, uom: "mm", mandatory: true, measured: 0 }] }));
    const user = userEvent.setup();
    render(<ShopFloorPage />);
    await screen.findByRole("region", { name: "Measurements" });
    await user.type(screen.getByLabelText("Reading for DIM-1"), "10.4");
    expect(screen.getByText("outside limits")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Record DIM-1" }));
    expect(mes.measure).toHaveBeenCalledWith(77, { characteristic: "DIM-1", actual: 10.4 });
    expect(await screen.findByText(/OUT of tolerance/)).toBeInTheDocument();
  });
});

describe("ShopFloorPage: work instruction steps", () => {
  const steps = () => [
    { id: 1, seq: 1, text: "Wear gloves and safety glasses", safety: true, mandatory: true, document: null, done: false },
    { id: 2, seq: 2, text: "Fit the housing", safety: false, mandatory: true, document: { item_number: "DWG-100", name: "Assembly drawing" }, done: false },
    { id: 3, seq: 3, text: "Inspect visually", safety: false, mandatory: false, document: { missing: true }, done: true },
  ];

  it("shows the steps in order before the start, with the warning, the document and what is missing", async () => {
    loaded(make({ instructions: { text: "", description: "", inspection_required: false, steps: steps() } }));
    const user = userEvent.setup();
    render(<ShopFloorPage />);
    await open(user, "OP10");
    const list = await screen.findByRole("region", { name: "Steps" });
    expect(within(list).getByRole("img", { name: "Safety step" })).toBeInTheDocument();
    expect(within(list).getByText(/DWG-100 Assembly drawing/)).toBeInTheDocument();
    expect(within(list).getByText(/document for this step is missing/)).toBeInTheDocument();
    expect(within(list).getByText("(optional)")).toBeInTheDocument();
    expect(within(list).queryByRole("button", { name: /Mark step/ })).toBeNull(); // nothing to tick before the start
  });

  it("while running: a safety step needs the acknowledgement, a plain one is ticked, and what is left is said", async () => {
    mes.completeStep.mockResolvedValue({});
    loaded(make({ open_execution: running(), instructions: { text: "", description: "", inspection_required: false, steps: steps() } }));
    const user = userEvent.setup();
    render(<ShopFloorPage />);
    const list = await screen.findByRole("region", { name: "Steps" });
    expect(within(list).getByText("2 required steps still to do before this operation can end.")).toBeInTheDocument();
    const safety = within(list).getByRole("button", { name: "Mark step 1 done" });
    expect(safety).toBeDisabled();
    await user.click(within(list).getByLabelText("I have read and understood the warning in step 1"));
    expect(safety).toBeEnabled();
    await user.click(safety);
    await waitFor(() => expect(mes.completeStep).toHaveBeenCalledWith(77, 1, { acknowledged: true }));
    await user.click(within(list).getByRole("button", { name: "Mark step 2 done" }));
    await waitFor(() => expect(mes.completeStep).toHaveBeenLastCalledWith(77, 2, { acknowledged: undefined }));
  });

  it("shows the server's refusal when a mandatory step blocks the End", async () => {
    mes.end.mockRejectedValue(Object.assign(new Error("Mandatory work instruction steps are not completed yet"), { status: 409, method: "POST" }));
    loaded(make({ open_execution: running(), instructions: { text: "", description: "", inspection_required: false, steps: steps() } }));
    const user = userEvent.setup();
    render(<ShopFloorPage />);
    await screen.findByRole("region", { name: "Steps" });
    await user.type(screen.getByLabelText("Accepted"), "10");
    await user.click(screen.getByRole("button", { name: /^End/ }));
    expect(await screen.findByText(/Mandatory work instruction steps are not completed yet/)).toBeInTheDocument();
  });
});

describe("ShopFloorPage: a step that cannot be done", () => {
  const steps = (over = []) => [
    { id: 1, seq: 1, text: "Load the bar", safety: false, mandatory: true, document: null, done: false, ...(over[0] || {}) },
    { id: 2, seq: 2, text: "Finish turn and measure", safety: false, mandatory: true, quality_check: true, document: null, done: false, ...(over[1] || {}) },
  ];

  it("asks for the reason and sends it", async () => {
    mes.stepNotDone.mockResolvedValue({ blocked: true });
    loaded(make({ open_execution: running(), instructions: { text: "", description: "", inspection_required: false, steps: steps() } }));
    const user = userEvent.setup();
    render(<ShopFloorPage />);
    const list = await screen.findByRole("region", { name: "Steps" });
    expect(within(list).getByRole("img", { name: "Quality check" })).toBeInTheDocument();
    await user.click(within(list).getByRole("button", { name: "Step 1 not done" }));
    const confirm = within(list).getByRole("button", { name: "Confirm step 1 not done" });
    expect(confirm).toBeDisabled(); // the reason is required
    await user.type(within(list).getByLabelText("Why can step 1 not be done?"), "No bar in the cell");
    await user.click(confirm);
    await waitFor(() => expect(mes.stepNotDone).toHaveBeenCalledWith(77, 1, { reason: "No bar in the cell" }));
    await waitFor(() => expect(within(list).queryByLabelText("Why can step 1 not be done?")).toBeNull()); // the question closes once it is sent
  });

  it("shows a step not done with its reason and holds the steps after it", async () => {
    loaded(make({ open_execution: running(), instructions: { text: "", description: "", inspection_required: false, steps: steps([{ not_done: true, reason: "Bar is bent" }]) } }));
    render(<ShopFloorPage />);
    const list = await screen.findByRole("region", { name: "Steps" });
    expect(within(list).getByText(/Not done: Bar is bent/)).toBeInTheDocument();
    expect(within(list).getByText("Waiting for step 1.")).toBeInTheDocument();
    expect(within(list).queryByRole("button", { name: "Mark step 2 done" })).toBeNull();
    expect(within(list).getByRole("button", { name: "Mark step 1 done" })).toBeEnabled(); // doing it later clears the hold
  });

  it("suggests the quantity of a material from the bill of material", async () => {
    mes.consume.mockResolvedValue({ item_number: "NUT-M8", lot_number: "L1", quantity: 20 });
    loaded(make({ open_execution: running() }));
    const user = userEvent.setup();
    render(<ShopFloorPage />);
    await user.click(await screen.findByRole("button", { name: "Use the suggested quantity 20" }));
    expect(screen.getByLabelText("Quantity")).toHaveValue("20");
  });
});

describe("ShopFloorPage: ending", () => {
  const endItem = (over) => make({ open_execution: running(), ...over });
  const endResult = (over = {}) => ({ execution: { id: 77, work_order: "WO-000001", operation: "OP10", qty_accepted: 3, qty_rejected: 0, run_minutes: 65, time_source: "SERVER", machine_counts: null }, operation_status: "IN_PROGRESS", work_order_status: "IN_PROGRESS", serials: [], lots: [], nonconforming_measurements: 0, non_conformance_suggested: false, ...over });

  it("catches a missing serial number before asking the server", async () => {
    loaded(endItem({ produces: { mode: "SERIAL", can_generate_serials: false } }));
    mes.end.mockResolvedValue(endResult({ serials: [{ serial_number: "A1" }, { serial_number: "A2" }, { serial_number: "A3" }] }));
    const user = userEvent.setup();
    render(<ShopFloorPage />);
    const section = await screen.findByRole("region", { name: "End the operation" });
    await user.type(within(section).getByLabelText("Accepted"), "3");
    await user.type(within(section).getByLabelText(/Serial numbers of the 3 accepted/), "A1 A2");
    await user.click(within(section).getByRole("button", { name: "End operation" }));
    expect(await within(section).findByText(/3 accepted need 3 serial numbers; 2 entered/)).toBeInTheDocument();
    expect(mes.end).not.toHaveBeenCalled();
    await user.type(within(section).getByLabelText(/Serial numbers of the 3 accepted/), " A3");
    await user.click(within(section).getByRole("button", { name: "End operation" }));
    expect(mes.end).toHaveBeenCalledWith(77, { accepted: 3, rejected: 0, serials: ["A1", "A2", "A3"] });
    const ended = await screen.findByRole("region", { name: "Operation ended" });
    expect(ended).toHaveTextContent("Serial numbers: A1, A2, A3");
  });

  it("raises a non-conformance when the server suggests one, and signs the job", async () => {
    loaded(endItem());
    mes.end.mockResolvedValue(endResult({ non_conformance_suggested: true, nonconforming_measurements: 1 }));
    mes.raiseNonConformance.mockResolvedValue({ issue: { code: "NC-1" } });
    mes.sign.mockResolvedValue({});
    const user = userEvent.setup();
    render(<ShopFloorPage />);
    const section = await screen.findByRole("region", { name: "End the operation" });
    await user.type(within(section).getByLabelText("Accepted"), "3");
    await user.click(within(section).getByRole("button", { name: "End operation" }));
    const ended = await screen.findByRole("region", { name: "Operation ended" });
    expect(ended).toHaveTextContent(/1 measurement\(s\) were out of tolerance/);
    await user.click(within(ended).getByRole("button", { name: "Raise a non-conformance" }));
    expect(mes.raiseNonConformance).toHaveBeenCalledWith(77, {});
    expect(await within(ended).findByText("Non-conformance NC-1")).toBeInTheDocument();
    await user.type(within(ended).getByLabelText("Sign off this job with your password"), "my-secret");
    await user.click(within(ended).getByRole("button", { name: "Sign off" }));
    expect(mes.sign).toHaveBeenCalledWith(77, { kind: "OPERATOR", password: "my-secret" });
  });

  it("asks for the password when the kind of work is signed at the end", async () => {
    loaded(endItem({ activity_kind: { code: "SIGNED", name: "Signed work", requires_buyoff: true } }));
    mes.end.mockResolvedValue(endResult());
    const user = userEvent.setup();
    render(<ShopFloorPage />);
    const section = await screen.findByRole("region", { name: "End the operation" });
    await user.type(within(section).getByLabelText("Accepted"), "1");
    await user.click(within(section).getByRole("button", { name: "End operation" }));
    expect(await within(section).findByText(/enter your password/)).toBeInTheDocument();
    expect(mes.end).not.toHaveBeenCalled();
    await user.type(within(section).getByLabelText(/Your password/), "pw");
    await user.click(within(section).getByRole("button", { name: "End operation" }));
    expect(mes.end).toHaveBeenCalledWith(77, { accepted: 1, rejected: 0, password: "pw" });
  });
});

describe("ShopFloorPage: entering times by hand", () => {
  it("sends the times as instants with the reason", async () => {
    loaded(make());
    mes.record.mockResolvedValue({ execution: { id: 5, work_order: "WO-000001", operation: "OP10", qty_accepted: 5, qty_rejected: 0, run_minutes: 120, time_source: "MANUAL" }, operation_status: "COMPLETED", work_order_status: "COMPLETED", serials: [], lots: [] });
    const user = userEvent.setup();
    render(<ShopFloorPage />);
    await open(user, "OP10");
    await user.click(screen.getByRole("button", { name: "Enter times by hand" }));
    const form = screen.getByRole("region", { name: "Enter times by hand" });
    await user.type(within(form).getByLabelText("Started"), "2026-11-30T08:00");
    await user.type(within(form).getByLabelText("Ended"), "2026-11-30T10:00");
    await user.type(within(form).getByLabelText("Accepted"), "5");
    await user.click(within(form).getByRole("button", { name: "Save the times" }));
    expect(await within(form).findByText(/Say why the times were not recorded/i)).toBeInTheDocument();
    expect(mes.record).not.toHaveBeenCalled();
    await user.type(within(form).getByLabelText(/Why were the times not recorded/), "Paper traveller");
    await user.click(within(form).getByRole("button", { name: "Save the times" }));
    const [wo, op, body] = mes.record.mock.calls[0];
    expect([wo, op]).toEqual(["WO-000001", "OP10"]);
    expect(body).toMatchObject({ accepted: 5, rejected: 0, entry_reason: "Paper traveller" });
    expect(body.started_at).toBe(new Date("2026-11-30T08:00").toISOString());
    expect(await screen.findByRole("region", { name: "Operation ended" })).toHaveTextContent("times entered by hand");
  });
});
