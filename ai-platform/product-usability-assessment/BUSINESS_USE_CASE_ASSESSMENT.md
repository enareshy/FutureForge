# Business Use Case Assessment

Rating scale: **Executable today** (steps exist in the UI and are backed by code and tests I could find) / **Executable with friction** (possible, but needs IDs, admin help or non-obvious navigation) / **Partial** / **Not executable**.
"Test support" lists the test files that exist for the screen; **I did not run any test for this assessment**, so no scenario is claimed as passing. The only end-to-end evidence is `ai-platform/docs/DEMO_PILOT.md` plus `scripts/demo_scenario.py`, which describe a scripted run on synthetic data.

Prerequisites common to all AI scenarios: AI API, its database (`ai` schema with pgvector) and a model provider are running; the user has the AI capability permissions; agent runs also need the agent worker. None of this can be set up from the UI.

---

## UC1 — Upload engineering documents, index them, ask questions

| | |
|---|---|
| Rating | **Executable with friction** |
| Steps that exist | `/ai/knowledge`: create source (code, name, kind, classification) → select source → "Upload file" (`ai.uploadDocument`) → page reports "Uploaded … job #N status" → `/ai/jobs` for indexing jobs → `/ai/chat` assistant mode, ask question → answer with citations or "Insufficient evidence". |
| Test support | `AiKnowledgePage.test.jsx`, `AiChatPage.test.jsx`, `aiApi.test.js`. Backend tests exist under `apps/ai-api/tests` (not run). |
| Friction | (1) A new user must know to create a *source* before uploading; no first-use guidance. (2) Source "kind" (manual/file/url/object) and "classification" are unexplained. (3) After upload there is no clear "indexed — you can ask now" state; the user checks a job status. (4) Supported file types and limits are not shown. (5) Chat has two modes (plain chat that is "not grounded in your documents" vs grounded assistant) on one page. (6) Citations show source code and document number, not document title/page/snippet. |
| Missing | Bulk upload / folder import (single-file form only — not found otherwise); per-document "ask about this document" shortcut. |
| Guided-workflow opportunity | "Add knowledge → upload → wait for ready → try a sample question" wizard. |

## UC2 — Search for product information and explore product structures

| | |
|---|---|
| Rating | **Executable today** |
| Steps | `/ai/product`: Items tab (search by key or name) → item detail with revisions → BOMs tab → BOM detail → Structure tab. Alternatively `/ai/search` for knowledge search. Enterprise `/pdm` and `/bom` also exist. |
| Test support | `AiProductBomPage.test.jsx`, `AiSearchPage.test.jsx`. |
| Friction | Three search entry points; product screens in the AI section duplicate enterprise PDM/BOM screens with different layouts; the AI product data is a *projection into the AI schema*, and the UI does not tell the user how fresh it is. Not verified: whether the AI product catalogue is populated automatically from PDM/BOM or only via the sync/seed path (it is populated by `seed_demo.py` in the demo; sync behaviour for live data was not traced). |

## UC3 — Compare BOM revisions and understand changes

| | |
|---|---|
| Rating | **Executable with friction** |
| Steps | `/ai/product` → Compare tab → choose BOM and two revisions (`ai.bomCompare`) → `DiffTable` shows change type (added/removed/changed), line key, child item id, and changed fields. |
| Test support | `AiProductBomPage.test.jsx` (whether it asserts the compare output was not checked). |
| Friction | Diff rows show `child_item_id` numbers (`AiProductBomPage.jsx:141`), not part numbers/names. No "compare with previous released revision" default. No plain-language summary of the change's significance. EBOM↔MBOM comparison (the demo's seal substitution) — not verified whether the Compare tab supports different BOM types. |

## UC4 — Analyse engineering change impact across product, manufacturing and quality

| | |
|---|---|
| Rating | **Executable with friction** (three separate screens, manual hops) |
| Steps | `/ai/product` → Change impact tab: affected items/BOMs with an `inferred` badge. `/ai/graph` → Change impact / Traceability tab. `/ai/manufacturing-quality` → Impact tab: enter numeric entity id → `qualityImpact(max_depth 3)`. `/ai/predictive` → `change_impact_risk` prediction type. Enterprise `/change` (ECR/ECO/ECN) holds the change records. |
| Test support | Tests exist for the Product/BOM, Graph and Manufacturing-quality pages individually. No test covering the cross-module flow was found. |
| Friction | There is **no single "analyse this change" screen**. The user must find the ECR's entity ID, then repeat the analysis in 3-4 places and combine results mentally. The `inferred` flag is not explained. Entering a numeric ID is required in the quality impact tab. |
| Guided-workflow opportunity | "Change impact" action on an ECR in `/change` that opens one combined view (product → manufacturing → quality → predicted risk) with each finding labelled *recorded* vs *inferred*. |

## UC5 — Identify recurring manufacturing quality issues

| | |
|---|---|
| Rating | **Executable with friction** |
| Steps | `/ai/manufacturing-quality` → **Analytics** tab → "Load" → results include `issues_by_product`, `issue_trends` and a "Repeat nonconformances" list (90-day window, fixed in code). Predictive `repeat_nonconformance_risk` type also exists. |
| Test support | `AiManufacturingQualityPage.test.jsx`. |
| Friction | The capability is present but hidden in the Analytics tab behind a button, labelled with raw codes; the window is not adjustable; the Overview and Quality issues tabs do not point to it. |

## UC6 — Explore supplier-related quality risks

| | |
|---|---|
| Rating | **Partial** |
| Steps | Manufacturing-quality → Suppliers tab (supplier list) and Analytics `defects_by_supplier`; Predictive `supplier_quality_risk` prediction type with a `supplier` subject (page lines 27, 57). |
| Gaps | Supplier tab is a list; no supplier detail page joining issues, inspections, parts supplied and predicted risk. Running a supplier prediction needs the supplier's numeric subject id. Not verified: whether supplier data exists outside the demo seed for a real customer (supplier master data is an *External* dependency — ERP/SRM — and no connector for it was found). |

## UC7 — Review predictive risks and recommendations

| | |
|---|---|
| Rating | **Executable today** for an analyst; **friction** for a business user |
| Steps | `/ai/predictive` → Predictions (run or list) → select → **Explain** (summary, contributing factors, limitations) → Recommendations tab (filter by status/severity/priority/overdue) → open a recommendation → record feedback; "Generate recommendations" (up to 10). |
| Test support | `AiPredictiveIntelligencePage.test.jsx`. |
| Friction | Prediction type is chosen from raw codes; subject by numeric ID; Models/Features/Datasets tabs are shown to everyone; explanation hidden behind a button; rule-based vs model-based is never stated in the UI (the demo doc states "rule-based"); no definition of what a "score of 83" means (scale, thresholds). |
| Strength | Explanation includes limitations; `insufficient_data` has its own state. |

## UC8 — Create and execute AI agents with human approvals

| | |
|---|---|
| Rating | **Executable today** for run + approve; **Executable with friction** for creation |
| Steps | Run: `/ai/agents` → select agent → enter input → answer with citations and confidence → rate (feedback). Governed flow: admin page `/ai/agents/admin` → Agents/Templates/Tools to define; an execution that needs approval pauses at *waiting approval*; the **Approvals** tab shows the exact bound agent version, step, tool version and arguments; the approver enters a decision reason (required for rejection) and approves/rejects; approval "releases the paused execution; it does not execute anything directly". `DEMO_PILOT.md` records this being demonstrated with `demo-governed-draft`. |
| Test support | `AiAgentAdminPage.test.jsx`. Backend approval and fencing tests are described in the audit documents (not run here). |
| Friction | The agent builder is tables and forms across 8 tabs (1,193-line page); no step-by-step creation from a template; agent definitions are immutable once published, but the UI does not explain the draft→publish lifecycle (not verified in detail). The business user who requested the run has no inline "waiting for approval by X" status on `/ai/agents` (not found); the approver has no inbox count outside the admin page. |

---

## Summary

| Use case | Today |
|---|---|
| UC1 Knowledge upload → ask | Executable with friction |
| UC2 Search & product structure | **Executable today** |
| UC3 BOM revision compare | Executable with friction |
| UC4 Change impact across domains | Executable with friction (no single view) |
| UC5 Recurring quality issues | Executable with friction (buried) |
| UC6 Supplier quality risk | Partial |
| UC7 Predictive risks & recommendations | **Executable today** (analyst); friction for business users |
| UC8 Agents with approvals | **Executable today** (run/approve); friction for creation |

None of the eight is "not executable". The consistent theme is that the *capability exists* but the path to it requires internal knowledge (IDs, tab names, raw codes, shell-based setup).
