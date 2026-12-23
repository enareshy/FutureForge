import React from "react";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

const list = () => vi.fn(() => Promise.resolve({ items: [] }));
vi.mock("../api.js", () => ({
  properties: { columns: vi.fn(async () => ({ definitions: [], defaults: [], values: {} })), get: vi.fn(), set: vi.fn() },
  pdm: {
    meta: vi.fn(), health: vi.fn(), metrics: vi.fn(), configuration: vi.fn(), items: vi.fn(), revisions: vi.fn(),
    revisionRules: vi.fn(), configurationRules: vi.fn(), baselines: vi.fn(), validationRules: vi.fn(), validationResults: vi.fn(),
    itemStructure: vi.fn(), itemWhereUsed: vi.fn(),
  },
  bom: {
    meta: vi.fn(), metrics: vi.fn(), health: vi.fn(), boms: vi.fn(), configuration: vi.fn(), units: vi.fn(),
    validationRules: vi.fn(), transformations: vi.fn(), baselines: vi.fn(), history: vi.fn(), bomRevisions: vi.fn(),
  },
  change: { meta: vi.fn(), health: vi.fn(), configuration: vi.fn(), requests: vi.fn(), orders: vi.fn(), notices: vi.fn() },
  manufacturingQuality: {
    meta: vi.fn(), health: vi.fn(), config: vi.fn(), issues: vi.fn(), inspections: vi.fn(), correctiveActions: vi.fn(),
    readiness: vi.fn(), metrics: vi.fn(), gaps: vi.fn(), recurrence: vi.fn(),
  },
  objects: { list: vi.fn() },
  search: { global: vi.fn(), history: vi.fn(), saved: vi.fn(), meta: vi.fn() },
  access: { shares: vi.fn(async () => ({ items: [] })) },
  iam: {
    users: vi.fn(async () => ({ items: [] })),
    groups: vi.fn(async () => ({ items: [] })),
    roles: vi.fn(async () => ({ items: [] })),
    orgs: vi.fn(async () => ({ items: [] })),
  },
}));
vi.mock("../aiApi.js", async (importActual) => {
  const actual = await importActual();
  return {
    ...actual,
    ai: {
      sources: vi.fn(), documents: vi.fn(), createSource: vi.fn(), deleteSource: vi.fn(), ingest: vi.fn(), uploadDocument: vi.fn(),
      reindexSource: vi.fn(), reindexDocument: vi.fn(), document: vi.fn(), updateDocument: vi.fn(), documentVersions: vi.fn(), deleteDocument: vi.fn(),
      predictions: vi.fn(), recommendations: vi.fn(), predictiveStats: vi.fn(), predictivePerformance: vi.fn(),
      predictionStats: vi.fn(), predictivePerformanceSummary: vi.fn(),
    },
    downloadDocument: vi.fn(),
  };
});

import { bom, change, manufacturingQuality as mq, objects, pdm } from "../api.js";
import { ai } from "../aiApi.js";
import PdmPage from "./PdmPage.jsx";
import BomPage from "./BomPage.jsx";
import ChangeManagementPage from "./ChangeManagementPage.jsx";
import ManufacturingQualityPage from "./ManufacturingQualityPage.jsx";
import AiKnowledgePage from "./AiKnowledgePage.jsx";

const wrap = (ui) => render(<MemoryRouter>{ui}</MemoryRouter>);
const http = (status, extra = {}) => Object.assign(new Error("x"), { status, method: "GET", ...extra });
const deferred = () => {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => ((resolve = res), (reject = rej)));
  return { promise, resolve, reject };
};
const ok = (items = []) => Promise.resolve({ items });
const fine = (value = {}) => Promise.resolve(value);

function pdmBase(items) {
  pdm.meta.mockResolvedValue({});
  pdm.health.mockResolvedValue({});
  pdm.metrics.mockResolvedValue({});
  pdm.configuration.mockResolvedValue({});
  pdm.items.mockImplementation(items);
  for (const k of ["revisions", "revisionRules", "configurationRules", "baselines", "validationRules", "validationResults"]) pdm[k].mockImplementation(() => ok());
  pdm.itemStructure.mockResolvedValue({});
  pdm.itemWhereUsed.mockResolvedValue({});
}

describe("PDM items list", () => {
  beforeEach(() => vi.clearAllMocks());

  it("shows loading - not 'no items' - until the first load finishes, then the empty state", async () => {
    const d = deferred();
    pdmBase(() => d.promise);
    wrap(<PdmPage />);
    expect(await screen.findByText("Loading items…")).toBeInTheDocument();
    expect(screen.queryByText("No items yet")).toBeNull();
    d.resolve({ items: [] });
    expect(await screen.findByText("No items yet")).toBeInTheDocument();
    expect(screen.queryByText("Loading items…")).toBeNull();
  });

  it("a failed load is an error with retry - never 'no items' - and retry recovers", async () => {
    const user = userEvent.setup();
    pdmBase(() => Promise.reject(http(500, { requestId: "req-pdm" })));
    wrap(<PdmPage />);
    await waitFor(() => expect(document.body.textContent).toMatch(/Reference: req-pdm/));
    expect(screen.queryByText("No items yet")).toBeNull();
    pdm.items.mockImplementation(() => ok([{ id: 1, item_number: "P-1", name: "Pump", item_type: "PART", status: "DRAFT", item_ref: "P-1" }]));
    await user.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("P-1")).toBeInTheDocument();
    expect(screen.queryByText("No items yet")).toBeNull();
  });

  it("lists items when they exist", async () => {
    pdmBase(() => ok([{ id: 1, item_number: "P-1", name: "Pump", item_type: "PART", status: "DRAFT", item_ref: "P-1" }]));
    wrap(<PdmPage />);
    expect(await screen.findByText("Pump")).toBeInTheDocument();
  });
});

describe("BOM headers list", () => {
  function bomBase(boms) {
    bom.meta.mockResolvedValue({});
    bom.metrics.mockResolvedValue({});
    bom.health.mockResolvedValue({});
    bom.boms.mockImplementation(boms);
    bom.configuration.mockResolvedValue({});
    bom.units.mockResolvedValue({ items: [] });
    for (const k of ["validationRules", "transformations", "baselines", "history"]) bom[k].mockImplementation(() => ok());
    bom.bomRevisions.mockResolvedValue({ items: [] });
  }
  beforeEach(() => vi.clearAllMocks());

  it("loading, then empty; failure is not empty", async () => {
    const d = deferred();
    bomBase(() => d.promise);
    const { unmount } = wrap(<BomPage />);
    expect(await screen.findByText("Loading BOMs…")).toBeInTheDocument();
    d.resolve({ items: [] });
    expect(await screen.findByText("No bills of material yet.")).toBeInTheDocument();
    unmount();

    bomBase(() => Promise.reject(http(503, { requestId: "req-bom" })));
    wrap(<BomPage />);
    await waitFor(() => expect(document.body.textContent).toMatch(/Reference: req-bom/));
    expect(screen.queryByText("No bills of material yet.")).toBeNull();
  });
});

describe("Change management lists", () => {
  function changeBase(requests, orders) {
    change.meta.mockResolvedValue({});
    change.health.mockResolvedValue({});
    change.configuration.mockResolvedValue({});
    change.requests.mockImplementation(requests);
    change.orders.mockImplementation(orders);
    change.notices.mockImplementation(() => ok());
  }
  beforeEach(() => vi.clearAllMocks());

  it("shows loading first, then 'no change requests' / 'no change orders' separately", async () => {
    const user = userEvent.setup();
    const d = deferred();
    changeBase(() => d.promise, () => ok());
    wrap(<ChangeManagementPage />);
    await user.click(screen.getByRole("button", { name: "Change requests (ECR)" }));
    expect(await screen.findByText("Loading change requests…")).toBeInTheDocument();
    d.resolve({ items: [] });
    expect(await screen.findByText("No change requests yet")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Change orders (ECO)" }));
    expect(await screen.findByText("No change orders yet")).toBeInTheDocument();
  });

  it("a failure is shown once with retry, and the lists do not claim to be empty", async () => {
    const user = userEvent.setup();
    changeBase(() => Promise.reject(http(500, { requestId: "req-chg" })), () => ok());
    wrap(<ChangeManagementPage />);
    await waitFor(() => expect(document.body.textContent).toMatch(/Reference: req-chg/));
    expect(screen.getAllByText(/Reference: req-chg/)).toHaveLength(1);
    await user.click(screen.getByRole("button", { name: "Change requests (ECR)" }));
    expect(screen.queryByText("No change requests yet")).toBeNull();
    change.requests.mockImplementation(() => ok([{ id: 1, request_number: "ECR-1", title: "Seal leak", category: "OTHER", priority: "NORMAL", status: "DRAFT" }]));
    await user.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("ECR-1")).toBeInTheDocument();
  });

  it("a permission refusal is not an empty list", async () => {
    const user = userEvent.setup();
    changeBase(() => Promise.reject(http(403)), () => ok());
    wrap(<ChangeManagementPage />);
    await user.click(await screen.findByRole("button", { name: "Change requests (ECR)" }));
    expect(screen.queryByText("No change requests yet")).toBeNull();
  });
});

describe("Manufacturing & Quality lists", () => {
  function mqBase() {
    mq.meta.mockResolvedValue({});
    mq.health.mockResolvedValue({});
    mq.config.mockResolvedValue({});
    objects.list.mockResolvedValue({ items: [] });
    mq.inspections.mockImplementation(() => ok());
    mq.correctiveActions.mockImplementation(() => ok());
    mq.readiness.mockImplementation(() => ok());
  }
  beforeEach(() => vi.clearAllMocks());

  it("issues: loading, empty, filtered-empty with Clear filters, failure with retry", async () => {
    const user = userEvent.setup();
    mqBase();
    const d = deferred();
    mq.issues.mockReturnValueOnce(d.promise);
    wrap(<ManufacturingQualityPage />);
    await user.click(await screen.findByRole("button", { name: "Quality issues" }));
    expect(await screen.findByText("Loading quality issues…")).toBeInTheDocument();
    expect(screen.queryByText("No quality issues recorded")).toBeNull();
    d.resolve({ items: [] });
    expect(await screen.findByText("No quality issues recorded")).toBeInTheDocument();

    // Filtering to nothing is "no matches", not "none recorded".
    mq.issues.mockResolvedValue({ items: [] });
    await user.selectOptions(screen.getAllByRole("combobox", { name: "Status" })[0], "OPEN");
    await user.click(screen.getByRole("button", { name: "Apply" }));
    expect(await screen.findByText("No quality issues match the current filters.")).toBeInTheDocument();
    expect(screen.queryByText("No quality issues recorded")).toBeNull();
    await user.click(screen.getByRole("button", { name: "Clear filters" }));
    expect(await screen.findByText("No quality issues recorded")).toBeInTheDocument();

    // A failure is an error with a working retry.
    mq.issues.mockRejectedValueOnce(http(500, { requestId: "req-mq" }));
    await user.click(screen.getByRole("button", { name: "Apply" }));
    await waitFor(() => expect(document.body.textContent).toMatch(/Reference: req-mq/));
    expect(screen.queryByText("No quality issues recorded")).toBeNull();
    mq.issues.mockResolvedValue({ items: [{ issue_ref: "I-1", code: "NC-1", title: "Crack", severity: "HIGH", status: "OPEN" }] });
    await user.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("NC-1")).toBeInTheDocument();
  });

  it("other tabs get their own load state", async () => {
    const user = userEvent.setup();
    mqBase();
    mq.inspections.mockImplementation(() => Promise.reject(http(500)));
    wrap(<ManufacturingQualityPage />);
    await user.click(await screen.findByRole("button", { name: "Inspections" }));
    expect(await screen.findByRole("button", { name: "Try again" })).toBeInTheDocument();
    expect(screen.queryByText("No inspections recorded")).toBeNull();
    await user.click(screen.getByRole("button", { name: "Corrective actions" }));
    expect(await screen.findByText("No corrective actions recorded")).toBeInTheDocument();
  });
});

describe("Knowledge sources and documents", () => {
  const src = { id: 1, code: "SRC", name: "Manuals", kind: "manual", status: "active", classification: "internal" };
  beforeEach(() => vi.clearAllMocks());

  it("loading, then empty with guidance", async () => {
    const d = deferred();
    ai.sources.mockReturnValue(d.promise);
    wrap(<AiKnowledgePage />);
    expect(await screen.findByText("Loading knowledge sources…")).toBeInTheDocument();
    expect(screen.queryByText("No knowledge sources yet")).toBeNull();
    d.resolve({ items: [] });
    expect(await screen.findByText("No knowledge sources yet")).toBeInTheDocument();
  });

  it("a failed source load is an error with retry, not 'no sources'", async () => {
    const user = userEvent.setup();
    ai.sources.mockRejectedValueOnce(http(500, { requestId: "req-src" }));
    wrap(<AiKnowledgePage />);
    await waitFor(() => expect(document.body.textContent).toMatch(/Reference: req-src/));
    expect(screen.queryByText("No knowledge sources yet")).toBeNull();
    ai.sources.mockResolvedValue({ items: [src] });
    await user.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("button", { name: "SRC" })).toBeInTheDocument();
  });

  it("a permission refusal on sources is 'unavailable', not empty", async () => {
    ai.sources.mockRejectedValue(http(403));
    wrap(<AiKnowledgePage />);
    expect(await screen.findByText("You don't have access to this")).toBeInTheDocument();
    expect(screen.queryByText("No knowledge sources yet")).toBeNull();
  });

  it("documents: loading, empty, and no stale documents from the previous source", async () => {
    const user = userEvent.setup();
    const other = { ...src, id: 2, code: "OTHER" };
    ai.sources.mockResolvedValue({ items: [src, other] });
    ai.documents.mockImplementation((id) =>
      id === 1
        ? Promise.resolve({ items: [{ id: 5, external_id: "doc-a", title: "Doc A", version: 1, status: "indexed", search_status: "indexed", size_bytes: 3 }] })
        : new Promise(() => {})
    );
    wrap(<AiKnowledgePage />);
    await user.click(await screen.findByRole("button", { name: "SRC" }));
    expect(await screen.findByText("Doc A")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "OTHER" }));
    expect(await screen.findByText("Loading documents…")).toBeInTheDocument();
    expect(screen.queryByText("Doc A")).toBeNull();
  });

  it("an empty source says no documents are indexed yet", async () => {
    const user = userEvent.setup();
    ai.sources.mockResolvedValue({ items: [src] });
    ai.documents.mockResolvedValue({ items: [] });
    wrap(<AiKnowledgePage />);
    await user.click(await screen.findByRole("button", { name: "SRC" }));
    expect(await screen.findByText("No documents indexed yet")).toBeInTheDocument();
  });
});
