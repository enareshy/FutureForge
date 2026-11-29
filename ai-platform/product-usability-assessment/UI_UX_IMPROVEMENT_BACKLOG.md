# UI/UX Improvement Backlog

Ordered by the Phase 13 prioritisation rules: (1) a new customer can start, (2) important operations can be completed, (3) ease for business users, (4) less developer dependence, (5) trust in AI, (6) consistency. Cosmetic items are placed last on purpose.
Each row points to the roadmap item (`P13-xxx`) in `PHASE_13_DEVELOPMENT_ROADMAP.md` that holds the acceptance criteria.
Evidence is from reading the JSX/CSS only; the app was not exercised in a browser for this backlog.

## A. Critical — blocks a customer from starting or operating safely

| # | Improvement | Affected pages / components | Roadmap |
|---|---|---|---|
| A1 | Remove the pre-filled `admin` / `HelixAdmin!42` values from the sign-in form and require a password change on first login of the seeded admin | `web/src/App.jsx` (`Login`, lines 105-107) | P13-001 |
| A2 | Replace the "Identity overview" landing page with a role-aware Home: setup checklist for admins, "my tasks / approvals" and shortcuts for business users | `pages/DashboardPage.jsx`, `App.jsx` routes, `NAV_SECTIONS` "My workspace" | P13-002 |
| A3 | Add an in-app Help route and Getting Started content (there is no help route today) | `App.jsx` (new route), new `pages/HelpPage.jsx`, topbar | P13-090 |

## B. High — important operations are possible but hard to complete

| # | Improvement | Affected pages / components | Roadmap |
|---|---|---|---|
| B1 | Replace numeric-ID text boxes with searchable pickers (shared `EntityPicker`) for quality impact, prediction subject, graph impact | `AiManufacturingQualityPage` (Impact tab, lines 223-226, 725), `AiPredictiveIntelligencePage` (run form, lines 262-264), `AiKnowledgeGraphPage`, `AiProductBomPage` | P13-040, P13-063, P13-070 |
| B2 | Chat citations: show document title, page/section and snippet (data already in `AiCitation`), consistent with the agent page | `AiChatPage.jsx` `CitationList` (lines 6-16), `AiAgentsPage.jsx`, `AiSearchPage.jsx` | P13-010 |
| B3 | Explain confidence in plain words and stop printing 4-decimal numbers | `AiChatPage.jsx` (lines ~630-640, 838), `AiAgentsPage.jsx`, `AiSearchPage.jsx` (line 526) | P13-011 |
| B4 | Add answer feedback (helpful / not helpful + reason) to chat; the API call `assistantFeedback` exists but no use was found in the page | `AiChatPage.jsx`, `aiApi.js:424` | P13-012 |
| B5 | Knowledge upload guidance: what a source is, supported formats/limits, classification meaning, and an explicit "indexed — ready to ask" state | `AiKnowledgePage.jsx` (source form lines ~280-330, upload form ~449) | P13-013, P13-014 |
| B6 | Human-readable AI errors instead of `code: message (request id)`, including a "you don't have access to X — ask your administrator" form | `AiChatPage.jsx` `describe()` (155-161), `AiDashboardPage.jsx` (line 41), all `AiApiError` handlers | P13-004 |
| B7 | Restructure the AI nav into "Use AI" and "Administer AI" groups; remove duplicate names that point to different pages (Manufacturing & quality, Predictive intelligence, Search) | `App.jsx` `NAV_SECTIONS` (lines ~233-280) | P13-020, P13-102 |
| B8 | "My approvals" card + count for agent and assistant approvals, visible outside the admin page | `AiAgentAdminPage` Approvals tab, `NotificationBell`, Home | P13-030 |
| B9 | Show part numbers / names (not `child_item_id`) in BOM diffs and graph lists | `AiProductBomPage.jsx` `DiffTable` (127-145), `AiKnowledgeGraphPage.jsx` | P13-050 |
| B10 | Show prediction drivers and score scale inline; surface "what data is missing" for `insufficient_data` | `AiPredictiveIntelligencePage.jsx` (prediction panel 779-808) | P13-071, P13-072 |
| B11 | Surface repeat nonconformances and analytics on the Overview / Quality issues tabs and allow choosing the window | `AiManufacturingQualityPage.jsx` (Analytics tab 653-700) | P13-060, P13-061 |
| B12 | AI health panel (API, worker, model provider, index) for administrators | `AiDashboardPage.jsx` | P13-080 |

## C. Medium — ease of use and consistency

| # | Improvement | Affected | Roadmap |
|---|---|---|---|
| C1 | Extract shared `Tabs`, `DataTable`, `Notice`, `EmptyState`, `ConfirmDialog` components; each AI page currently re-implements them | all 17 `Ai*Page.jsx`, `components/` | P13-100 |
| C2 | Move ML-operator tabs (Models, Features, Datasets) behind an admin view | `AiPredictiveIntelligencePage.jsx` | P13-073 |
| C3 | Starter prompts per role in Copilot; approval reason field for assistant actions (currently hard-coded "Approved in Copilot") | `AiChatPage.jsx` (line 280) | P13-015 |
| C4 | Agent run timeline for the requester; pending-approval status | `AiAgentsPage.jsx` | P13-031, P13-033 |
| C5 | Create-agent-from-template wizard | `AiAgentAdminPage.jsx` Templates/Agents tabs | P13-032 |
| C6 | Compare vs previous released revision shortcut; labelled AI summary | `AiProductBomPage.jsx` Compare tab | P13-051, P13-052 |
| C7 | Supplier detail view joining issues, inspections and predicted risk | `AiManufacturingQualityPage.jsx` Suppliers tab | P13-062 |
| C8 | Tab semantics (`role="tablist"`/`tab`), form labels, focus handling, more than one responsive breakpoint (today: one at 980px, aria in 4 files) | `styles.css`, all tabbed pages | P13-110, P13-111 |
| C9 | Contextual help icons and glossary tooltips for AI terms (confidence, inferred, classification, insufficient evidence) | all AI pages | P13-091 |

## D. Low — polish

| # | Improvement | Affected | Roadmap |
|---|---|---|---|
| D1 | Replace `window.confirm` with the app's dialog (graph archive, other deletes) | `AiKnowledgeGraphPage.jsx` (line 254) and others | P13-101 |
| D2 | Page tests for the nine AI pages without one | `AiDashboard`, `AiAgents`, `AiJobs`, `AiModels`, `AiExperiments`, `AiEvaluations`, `AiUsage`, `AiEvents`, `AiAudit` | P13-112 |
| D3 | Decide the fate of `ai-platform/apps/web-ai` (one-page stub duplicating `AiDashboardPage`) | `apps/web-ai` | P13-120 |

## E. Known inconsistencies observed

- Tab strips are built as `btn` / `btn ghost` toggles on each page (for example `AiProductBomPage.jsx:376`, `AiKnowledgeGraphPage.jsx:294`) with no shared component.
- Loading states differ: `<p className="muted">Loading …</p>` on some pages, button text swap (`Running…`) on others, nothing on tab switches that lazy-load (for example Manufacturing tabs call loaders in `useEffect`).
- Empty states differ: "Select an agent to run it.", "No differences.", "Load analytics.", "No explanation recorded." — wording and tone vary and none says what to do next.
- Success messages use `notice` on some pages and are absent on others.
- Page header pattern (`topbar` + `brand` + `h1` + `sub`) is consistent, which is a good base for a shared `PageHeader`.
