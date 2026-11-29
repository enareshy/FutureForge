# Module Usability Matrix

Status vocabulary: **Usable** = implemented and usable; **Hard** = implemented but difficult/incomplete; **Partial**; **Missing**; **External** = depends on a system outside the platform.
All UI references are in `web/src` (the Helix console). Roadmap-only items are listed at the end of each module and are not counted as implemented.
"Not verified" means the page was not read in depth for this assessment.

---

## 1. Identity & Access Management

| | |
|---|---|
| Problem solved | Who may sign in and what they may do, across enterprise and AI features. |
| Intended user | Customer administrator; security officer. |
| Pages | Users, Groups, Roles, Permissions, Authorization, Security model, Authentication, Sessions, MFA, Policy (`App.jsx` routes). |
| AI linkage | AI API reuses enterprise IAM: each AI capability maps to `<resource>:<action>` (`ai_api/security/permissions.py`, overridable by `AI_PERMISSION_MAP`). |
| Status | **Usable** for experts; **Hard** for a first-time admin. |
| Gaps | No guided "add a user and give them AI access" flow. Which permission codes unlock which AI page is not documented in the UI. Errors from the AI API are rendered as `code: message (request <id>)` (`AiChatPage.jsx:155-161`), so a permission failure reads as a technical code, not as "ask your administrator for the `chat.execute` capability" (exact message text for each failure was not exercised). Login form is pre-filled with the seeded admin credentials (`App.jsx:106-107`). Password reset says "Ask an operator to complete it" — it is not self-service end to end. |
| Customer-ready improvements | Permission-to-feature map shown in Role detail; "AI access" role template; first-login forced password change; remove pre-filled credentials. See P13-001, P13-005, P13-006. |

## 2. Organization & Administration

| | |
|---|---|
| Problem solved | Tenants, organizations, configuration, deployment editions, migration/onboarding. |
| Pages | Organizations, Tenants (platform admin), Configuration, Metadata, Platform properties, Deployment & editions, "Migration & onboarding", Data exchange. |
| Status | **Usable** but **Hard** to sequence. |
| Gaps | Landing page is the IAM counter page. "Migration & onboarding" is data-migration tooling, not a customer onboarding checklist. No indicator of "setup completeness" (org created? users added? knowledge source added? model provider configured?). Not verified: field-level form validation messages on these pages. |
| Improvements | Setup checklist on the landing page driven by real counts (the endpoints already used by `DashboardPage`). P13-002. |

## 3. Enterprise Knowledge Assistant

| | |
|---|---|
| Problem solved | Ask questions over the customer's own documents with citations. |
| Intended user | Any engineer/planner/quality user (ask); knowledge manager (sources/upload). |
| Pages | `/ai/chat` (`AiChatPage.jsx`, 972 lines), `/ai/knowledge` (`AiKnowledgePage.jsx`, 498), `/ai/jobs` (indexing jobs). |
| Inputs | Source (code, name, kind manual/file/url/object, classification), file upload, question text, task mode (ask/explain …). |
| Operations (evidence) | Create/delete source; upload file → indexing job; reindex source/document; delete document; ask with streaming; approve/reject assistant actions (`approveAssistantAction`, line 280). |
| Outputs | Markdown answer, citations list, confidence, "Insufficient evidence … does not fabricate sources" state (`AiChatPage.jsx:628-631`). |
| Status | **Usable** (tested: `AiChatPage.test.jsx`, `AiKnowledgePage.test.jsx`). |
| Gaps | (a) Citation in chat shows `source_code · document N` only (`CitationList`, line 15-16) — no document title, page or snippet, although the API returns `page`, `section`, `snippet` (`aiApi.js` typedef). The agent page does show snippets, so behaviour is inconsistent. (b) Confidence is printed as a raw number to 4 decimals with no scale or meaning. (c) The chat page says "Start a conversation. Answers are not grounded in your documents." for plain chat vs grounded assistant mode — two modes on one page; a user must know which toggle to choose. (d) No visible per-answer feedback control found on the chat page (the API has `assistantFeedback`, `aiApi.js:424`; no use of it was found in `AiChatPage.jsx`). (e) Indexing is asynchronous: upload returns "job #N status"; there is no document-level progress or "ready to ask" indicator beyond status badges. (f) Supported file types, size limits and classification meaning are not explained in the upload form. |
| Improvements | Rich citation card with title, page and snippet; plain-language confidence; feedback buttons; supported-format hint; "ready" status on document. P13-010 to P13-014. |

## 4. Enterprise Search

| | |
|---|---|
| Pages | `/ai/search` (`AiSearchPage.jsx`, 543), plus the older "Search & discovery" (`/search`) and "Enterprise search" (`/search/foundation`), `/search/admin`. |
| Operations | Query authorized knowledge; filters (for example external_id); save searches; findings with confidence. |
| Status | **Usable** (tested: `AiSearchPage.test.jsx`). |
| Gaps | Three search entry points with overlapping names and no guidance on which searches what (enterprise objects vs AI knowledge). Not verified: ranking explanations and empty-result messages. |
| Improvements | One global search entry with scope selector; rename nav items by what they search. P13-020. |

## 5. Enterprise AI Copilot

| | |
|---|---|
| Pages | Same `/ai/chat` page; assistant mode with task selector; streaming; assistant "actions" that need approval. |
| Status | **Usable**; **Hard** to discover (it shares a page with the plain chat). |
| Gaps | Human-approval of assistant actions exists (`approveAssistantAction` with a hard-coded reason "Approved in Copilot", `AiChatPage.jsx:280`) — the reviewer cannot enter their own reason there. Copilot has no "what can I ask?" starter prompts (not found in code). |
| Improvements | Starter prompts per role; reason field on approve/reject. P13-015. |

## 6. AI Agent Platform

| | |
|---|---|
| Problem solved | Run governed multi-step agents with human approval gates. |
| Intended users | Business user (run an agent: `AiAgentsPage.jsx`); platform/AI admin (`AiAgentAdminPage.jsx`, 1,193 lines, tabs Agents/Templates/Tools/approvals inbox). |
| Inputs | Free-text "Input" for a run. Agents/templates/tools managed by admins; published definitions are immutable. |
| Operations (evidence) | Run an agent; see answer with citations (rank, source, snippet); thumbs-style rating via `createFeedback` (`AiAgentsPage.jsx:84`); admin tabs Agents, Tools, Templates, Executions, Schedules, Memory, Monitoring, Approvals. |
| Status | **Usable** for running; **Hard** for building (no wizard, three tabs of tables). Approval flow was demonstrated end-to-end in `DEMO_PILOT.md` (waiting_approval → approve → resume) and `AiAgentAdminPage.test.jsx` exists. |
| Gaps | A run returns a single answer block; step-by-step execution visibility for the **business** user (what tool was called, what is waiting for whom) was not found on `AiAgentsPage` — Executions and Monitoring tabs live in the admin page. Approvals live in the **Approvals** tab of the admin page (it shows the bound agent version, step, tool version and arguments, and has a "Decision reason" field that is required only for rejection); approvers must go there; not verified whether approvers without admin rights can reach the approvals inbox from the nav (`/ai/agents/admin` is not flagged admin-only in `NAV_SECTIONS`, but the backend enforces `agent_approvals.*`). No "my pending approvals" count on the landing page or Inbox. |
| Improvements | "My approvals" card on the landing page and Inbox; run timeline on `AiAgentsPage`; agent creation from template wizard. P13-030 to P13-033. |

## 7. Knowledge Graph & Digital Thread

| | |
|---|---|
| Pages | `/ai/graph` (`AiKnowledgeGraphPage.jsx`, 623) with tabs Entities, Digital thread, Where-used, Change impact, Traceability, Types; also enterprise `/digital-thread`, `/traceability`. |
| Operations | Search entities, view detail, neighbors, versions, archive (browser `confirm`), digital thread view, change-impact run. |
| Status | **Usable** (tested). |
| Gaps | Entities are identified by `stable_key` and numeric `ID` (lines 63, 348-350). Business users think in part numbers/ECR numbers; stable keys help but IDs surface everywhere. No graphical visualization on the AI page (tables and lists; enterprise `ObjectGraphView` component exists separately). Two "digital thread" pages exist. |
| Improvements | Name-first display with search-as-you-type pickers; reuse `ObjectGraphView` for neighbors; link AI graph ↔ enterprise digital thread. P13-040. |

## 8. Product & BOM Intelligence

| | |
|---|---|
| Pages | `/ai/product` (`AiProductBomPage.jsx`, 695), tabs: Items, BOMs, Structure, Compare, Intelligence, Quality, Change impact. |
| Operations | Browse items/revisions/BOMs; structure view; **BOM compare** with `DiffTable` (change type, line key, child item, changed fields — `AiProductBomPage.jsx:127-145`); change impact showing affected items/BOMs and an `inferred` badge (lines 678-683). |
| Status | **Usable** (tested: `AiProductBomPage.test.jsx`). |
| Gaps | Diff shows `child_item_id` numbers rather than part numbers/names. Compare needs two revisions to be picked from lists; no "compare to previous released revision" shortcut. No narrative summary of what the change means. The "inferred" badge has no explanation. |
| Improvements | Show part number and name in diffs; one-click "vs previous revision"; optional AI-written summary clearly labelled as generated. P13-050 to P13-052. |

## 9. Manufacturing Intelligence

| | |
|---|---|
| Pages | `/ai/manufacturing-quality` (`AiManufacturingQualityPage.jsx`, 757), tabs Overview, Plants, Processes, Operations, Quality issues, Inspections, Actions, Suppliers, Analytics, Impact; enterprise `/manufacturing-quality`. |
| Status | **Usable** (tested: `AiManufacturingQualityPage.test.jsx`). |
| Gaps | The Overview tab is counters only; the useful analysis (`issues_by_product`, `defects_by_supplier`, `issue_trends`, via `ai.qualityAnalytics`) is hidden in the **Analytics** tab, where the analysis type is a dropdown of raw code names (page lines ~660-672) and the results are a generic table. Plant/process navigation requires drilling through tabs. Same "enterprise vs AI" duplicate naming. |
| Improvements | Overview with top issues and trend; drill-through from counter to filtered list; readable analysis names. P13-060. |

## 10. Quality Intelligence

| | |
|---|---|
| Pages | Same page (Inspections, Actions, Suppliers, Impact tabs); stats include `supplier_issues` (line 328). |
| Operations | Browse inspections/actions, supplier list, **quality impact** from an entity ID (`ai.qualityImpact({entity_id, max_depth:3})`). |
| Status | **Usable but buried.** |
| Gaps | **Recurring issue identification exists** (`ai.qualityRepeatIssues({window_days: 90})`, rendered as "Repeat nonconformances" at the bottom of the Analytics tab) but it only loads when the user presses the Analytics button, the 90-day window is hard-coded (no control), and it is not reachable from the Quality issues tab where a user would look. The Suppliers tab is a list (`supplier_ref`, `supplier_name`, ...); links to supplier-quality predictions are not wired from this tab (not found). Impact requires a numeric entity ID typed by hand. |
| Improvements | Surface repeat issues on Overview and Quality issues; window selector; supplier detail with linked predictions; entity picker. P13-061 to P13-063. |

## 11. Predictive Intelligence

| | |
|---|---|
| Pages | `/ai/predictive` (`AiPredictiveIntelligencePage.jsx`, 1,387 — largest), tabs Overview, Predictions, Recommendations, Models, Features, Datasets, Analytics, Schedules; enterprise `/predictive-intelligence`. |
| Operations | Run a prediction (type, subject type, numeric subject id, observation window, optional model key); view prediction; **explain prediction** (`explainPrediction`, line 248); generate recommendations (max 10); filter recommendations by status/severity/priority/overdue; recommendation feedback; models, features, datasets. |
| Status | **Usable** by a technical analyst; **Hard** for a business user. |
| Gaps | Prediction types include `supplier_quality_risk`, `change_impact_risk` (lines 27-42) but are selected from raw codes. Subject must be a numeric id. The explanation view is a strength (summary, contributing-factors table and a "limitations" list, `AiPredictiveIntelligencePage.jsx:791-808`), but it only appears after pressing an explain button; the prediction panel itself shows the stored explanation text or "No explanation recorded." (lines 779-782), so by default a user sees a score without its drivers. `insufficient_data` is a badge state (line 84) — good, but no instruction on what data to add. Models/Features/Datasets tabs are ML-operator concepts shown to every user. Rule-based vs model-based is not explained (demo doc: "score 83, rule-based"). |
| Improvements | Subject picker; show top drivers inline; "what data is missing" message; move Models/Features/Datasets to an admin area. P13-070 to P13-073. |

## 12. Integration, Events & Monitoring

| | |
|---|---|
| Pages | Enterprise: Integration hub, Events, Jobs (9 pages: dashboard, list, execution, workers, dead-letter, queues, schedules, admin, detail), Audit, Notifications, Data observability. AI: `/ai/events`, `/ai/audit`, `/ai/usage`, `/ai/jobs`. |
| Status | **Usable** for operators; **External** for the AI stack health. |
| Gaps | AI events/audit are admin-flagged (good). No single "system health" page that tells an admin in one place whether the AI API, worker, search index and model provider are healthy (`AiDashboardPage` shows providers/features/models/usage only). Monitoring (Prometheus/Grafana) is infrastructure, not in the console. |
| Improvements | Health panel on the AI dashboard fed by existing readiness endpoints. P13-080. |

---

## Cross-module observations

1. Every module is a **tab-and-table console**. The domain content is present, but outcomes ("here is what you should do next") are rare.
2. Identifiers (numeric IDs, stable keys, `source_code#chunk_index`) are exposed as primary labels in at least six pages.
3. Help text is limited to a one-line `sub` under each H1.
4. Not verified: page-level behaviour for each non-AI enterprise module (PDM, change management, requirements …). They were out of scope of the "Only assess modules relevant to this list" instruction beyond the twelve above.

## Roadmap-only items (not implemented; not scored above)

From `ai-platform/docs/STAGE5_COPILOT_DESIGN.md`/`STAGE6_AGENT_PLATFORM_DESIGN.md` and the audit tracker: OpenSearch as the deployed default (configmap still `SEARCH_PROVIDER: "postgres"`), live Kubernetes rollout, worker high availability, Alertmanager delivery, off-site backups. These are operations items, not customer-facing features.
