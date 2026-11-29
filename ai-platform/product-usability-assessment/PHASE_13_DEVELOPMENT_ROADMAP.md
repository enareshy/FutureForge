# Phase 13 Development Roadmap

Each item is one independently releasable increment. "Scope" says what to build; **FE** = frontend only (`web/src`), **BE** = needs an API change (call it out for security/authorization review), **Docs** = content only.
Priorities follow the Phase 13 rules: first-run ability, completing key operations, business-user ease, less developer dependence, AI trust, consistency.
Nothing here weakens authorization, approvals or tenant isolation; items that touch those are marked and need explicit review.

## Recommended sequence

| Wave | Goal | Items |
|---|---|---|
| 1 — Start | A new customer can sign in safely, see where to begin and get help | P13-001, P13-002, P13-090, P13-092, P13-004, P13-005 |
| 2 — Complete | Key scenarios stop requiring IDs and hidden tabs | P13-040, P13-063, P13-070, P13-061, P13-060, P13-050, P13-013, P13-014, P13-020, P13-102 |
| 3 — Trust | Business users can read and trust AI output | P13-010, P13-011, P13-012, P13-071, P13-072, P13-030, P13-052 |
| 4 — Independence | Admin self-service | P13-080, P13-093, P13-091, P13-094, P13-006, P13-032 |
| 5 — Consistency | One cohesive product | P13-100, P13-110, P13-111, P13-073, P13-101, P13-103, P13-112, P13-120 and the remaining Medium/Low items |

---

## Wave 1 — Start

### P13-001 — Remove pre-filled credentials from the sign-in form
- **Module/screen:** Sign-in (`web/src/App.jsx`, `Login`).
- **Current:** `username` initialises to `"admin"` and `password` to `"HelixAdmin!42"` (lines 106-107), so the seeded super-admin password is shown/submittable to every visitor.
- **Problem:** Poor first impression for a customer and a security exposure if the seed account is still active.
- **Proposal:** Empty fields; on first login of a seeded account require a password change; document how to rotate the seed password.
- **Benefit:** Safe, professional first login.
- **Priority:** Critical. **Dependencies:** Decision from the security owner on seeded-account policy (the forced change is **BE** and touches authentication — requires security review; the field defaults are **FE** only).
- **Scope:** FE: clear defaults. BE (separate review): "must change password" flag honoured by the login flow.
- **Acceptance:** Sign-in page renders empty fields; existing login tests updated; seeded admin is forced to set a new password before reaching any page; no auth bypass introduced.

### P13-002 — Role-aware Home with setup checklist
- **Screen:** `/` (`DashboardPage.jsx`, 53 lines; currently "Identity overview").
- **Current:** Six IAM counters and a developer-oriented caption.
- **Problem:** No orientation for business users; no admin onboarding path.
- **Proposal:** Replace with Home: (a) admin: checklist (organization created, users added, model provider configured, first knowledge source indexed, first agent published) computed from existing list endpoints; (b) user: my tasks/approvals, recent items, shortcuts to Copilot, Search, Product, Quality; (c) keep IAM counters on an "Administration overview" link.
- **Benefit:** Customer knows what to do first and what needs attention.
- **Priority:** Critical. **Dependencies:** none for the checklist (FE). A "pending approvals" count may need a **BE** endpoint (see P13-030).
- **Scope:** FE; reuse `iam.*`, `ai.*` list calls with `pageSize=1`.
- **Acceptance:** Admin on an empty tenant sees an unchecked checklist with working links; checks flip as data is created; a plain user never sees admin items; page tolerates denied (403) calls without error banners; test added.

### P13-090 — In-app Help Centre route
- **Screen:** new `/help`, top bar link.
- **Current:** No help route or help component.
- **Proposal:** Searchable Markdown help rendered with `aiMarkdown.jsx`; role-aware visibility.
- **Benefit:** Customers can self-serve.
- **Priority:** Critical. **Dependencies:** content from P13-092. **Scope:** FE + Docs.
- **Acceptance:** `/help` reachable from every page; search finds topics; admin-only topics hidden from non-admins; renders without network calls.

### P13-092 — Getting Started and Administrator guide content
- **Scope:** Docs (see `HELP_AND_DOCUMENTATION_PLAN.md` §2-3).
- **Problem:** All existing docs target engineers.
- **Priority:** High. **Dependencies:** P13-090 (can be written in parallel as Markdown).
- **Acceptance:** A person who did not build the product completes first login → add user → grant AI access → upload document → ask a question using only the guide.

### P13-004 — Human-readable AI errors
- **Screens:** all AI pages; `describe()` in `AiChatPage.jsx:155-161`; `AiDashboardPage.jsx:41`.
- **Current:** `code: message (request <id>)`; dashboard shows "AI API unavailable (…)".
- **Proposal:** Shared `describeAiError()` mapping known codes/statuses (401, 403, 404, 409, 422, 429, 5xx, network/timeout) to a sentence plus "what to do", keeping the request id as a copyable detail.
- **Priority:** High. **Dependencies:** list of error codes from `ai_api/api/errors.py`. **Scope:** FE.
- **Acceptance:** 403 states which capability is missing and to contact the administrator; network failure says the AI service is unreachable; unit tests per mapped class; no raw stack/internal detail displayed.

### P13-005 — AI access map and role template
- **Screen:** Role detail / Permissions pages.
- **Current:** AI capability → `<resource>:<action>` mapping lives only in `permissions.py` (overridable via `AI_PERMISSION_MAP`); not visible in the console.
- **Proposal:** Read-only table in the Help/Role UI listing each AI feature and the permission that unlocks it; ship an "AI user" and "AI approver" role template via configuration.
- **Priority:** High. **Dependencies:** Confirm which resource codes the IAM seed actually defines (not verified in this assessment). **Scope:** FE + Docs; role template is **BE seed** change needing review.
- **Acceptance:** Admin can see which role to give a person so Copilot works; granting the template role produces working Copilot access in a test tenant; no existing role's permissions change.

---

## Wave 2 — Complete

### P13-040 — Shared `EntityPicker`
- **Current:** Numeric IDs typed into text boxes (quality impact, prediction subject).
- **Proposal:** Typeahead picker using existing item/entity/supplier list endpoints, showing key + name and returning the id.
- **Benefit:** Removes the need to know internal IDs.
- **Priority:** High. **Dependencies:** none. **Scope:** FE component with tests.
- **Acceptance:** Searching by part number or name lists matches the user is authorized to see; selection returns the numeric id; keyboard accessible.

### P13-063 — Quality impact uses picker
- **Screen:** Manufacturing & quality → Impact (`AiManufacturingQualityPage.jsx:223-226,725`). **Priority:** High. **Dependencies:** P13-040.
- **Acceptance:** User selects a part/process/issue by name; result unchanged from current numeric call; empty/no-result message explains scope.

### P13-070 — Prediction subject picker
- **Screen:** Predictive → run form (`AiPredictiveIntelligencePage.jsx:262-264`). **Priority:** High. **Dependencies:** P13-040.
- **Acceptance:** Prediction type selection filters the subject kinds offered (part, supplier, process …); the "A numeric subject id is required" error cannot occur through the UI; type names shown in readable form.

### P13-060 — Manufacturing & quality overview with real insights
- **Current:** Overview counters; analysis hidden in Analytics tab. **Proposal:** Overview shows top products/suppliers by issues and an issue trend using `qualityAnalytics`, each linking to a filtered list. **Priority:** High. **Scope:** FE.
- **Acceptance:** Overview loads at least top issues and trend without clicking; empty data shows guidance; readable titles instead of `issues_by_product`.

### P13-061 — Surface repeat nonconformances; adjustable window
- **Current:** `qualityRepeatIssues({window_days: 90})` fixed, only on Analytics button. **Proposal:** Panel on Overview and Quality issues with a 30/90/180-day selector. **Priority:** High. **Scope:** FE.
- **Acceptance:** Window selector changes the request parameter; list identifies part and failure mode; link to the issues.

### P13-050 — Part numbers in BOM diff and graph lists
- **Current:** `child_item_id` in `DiffTable`. **Proposal:** Display part number + name (resolve through the loaded items or API field if available — **BE** only if the compare response lacks them; not verified). **Priority:** High.
- **Acceptance:** Every diff row shows a part number; ids remain in a tooltip/detail.

### P13-013 / P13-014 — Knowledge setup guidance and "ready" state
- **Screen:** Knowledge sources (`AiKnowledgePage.jsx`).
- **Proposal:** Inline help for source kind/classification; supported-formats and size limit text (must be read from backend limits, not guessed); after upload show per-document indexing progress and "Ready to ask" with a button that opens Copilot scoped to that source; empty-state wizard for the first source.
- **Priority:** High. **Dependencies:** confirm upload limits from `ai-api` settings. **Scope:** FE (+ BE only if limits are not exposed).
- **Acceptance:** A new admin can create a source, upload, see "Ready", and click through to ask a question without leaving guidance; failure states name the reason.

### P13-020 — Search entry clarity
- **Current:** `/search`, `/search/foundation`, `/ai/search`. **Proposal:** Rename nav entries by scope ("Find objects", "Find in documents (AI)") and add cross-links on each page. **Priority:** High. **Scope:** FE.
- **Acceptance:** Each page states what it searches and links to the others.

### P13-102 — Restructure the AI navigation
- **Current:** 17 flat items; duplicates with Engineering section. **Proposal:** "Use AI" (Copilot, Search, Knowledge, Agents, Graph, Product, Quality, Predictive) and "Administer AI" (Agent platform, Models, Experiments, Evaluations, Usage, Events, Audit); remove or rename duplicates. **Priority:** High. **Scope:** FE (`NAV_SECTIONS`).
- **Acceptance:** No two nav items share a label; administer group visible only to admins per existing flags; nav tests (if any) updated.

---

## Wave 3 — Trust

### P13-010 — Rich citations
- **Current:** `source_code · document N` in chat; snippets only on the agent page. **Proposal:** Shared `CitationCard` (title, page/section, snippet, link, classification) used in chat, agents, search. **Priority:** High. **Dependencies:** document title available in the citation or resolvable (not verified; `AiCitation` carries `page`, `section`, `snippet` but no title). **Scope:** FE; BE if the title must be added to the response (needs authorization review so titles are only returned for authorized documents).
- **Acceptance:** Every cited answer shows readable source name + snippet; unauthorized documents never appear.

### P13-011 — Plain-language confidence
- **Proposal:** Replace 4-decimal numbers with labelled bands (for example High/Medium/Low) with a tooltip explaining how it is computed, plus the numeric value on hover. **Priority:** High. **Dependencies:** product definition of bands. **Scope:** FE.
- **Acceptance:** No raw 4-decimal confidence in the primary view; tooltip text approved by product; same component on all AI pages.

### P13-012 — Answer feedback in chat
- **Current:** `assistantFeedback` API exists; not used on the chat page. **Proposal:** Helpful / Not helpful + optional reason, shown per answer. **Priority:** High. **Scope:** FE.
- **Acceptance:** Feedback stored through the existing endpoint; visible in Evaluations; cannot be submitted twice without confirmation.

### P13-071 — Prediction drivers and score scale inline
- **Current:** Explanation behind a button (`:791-808`). **Proposal:** Show top contributing factors and limitations in the prediction panel by default, with the score scale and whether the result is rule-based or model-based. **Priority:** High. **Scope:** FE (+ BE only if method type is not in the payload).
- **Acceptance:** Opening a prediction shows score, band, top drivers, limitations and method without an extra click.

### P13-072 — Insufficient-data guidance
- **Proposal:** When state is `insufficient_data`, list what is missing (feature/dataset) and how to supply it. **Priority:** Medium. **Dependencies:** whether the API reports what is missing (not verified). 
- **Acceptance:** No bare "insufficient_data" badge; message names missing inputs or says the cause is unavailable.

### P13-030 / P13-033 — My approvals and pending status
- **Current:** Approvals live in the admin page Approvals tab. **Proposal:** Count + list on Home and Inbox for users with approval capability; requester sees "waiting for approval" on their run. **Priority:** High. **Dependencies:** **BE** read endpoint scoped to the user's own approvals if one does not already exist (not verified); must reuse `agent_approvals.read/decide` authorization.
- **Acceptance:** An approver sees their pending items without admin access to agent definitions; approve/reject still requires the existing capability and binds to the same step/tool/arguments; audit entries unchanged.

### P13-052 — Explain "inferred"; optional labelled AI summary
- **Proposal:** Tooltip/legend for the `inferred` badge; optional generated change summary clearly marked "AI-generated — verify". **Priority:** Medium. **Dependencies:** model provider. **Scope:** FE (+ BE for summary endpoint, needs review).
- **Acceptance:** Every inferred item has an explanation; generated text is visually distinct and cites the diff it summarises.

---

## Wave 4 — Independence

### P13-080 — AI health panel
- **Proposal:** Admin panel with API, worker, model provider, index and queue health from existing readiness/metrics endpoints; link to troubleshooting. **Priority:** High. **Dependencies:** confirm endpoints. **Scope:** FE.
- **Acceptance:** Admin sees red/green per component with a plain-language next step.

### P13-093 — Load/remove sample data from the console
- **Current:** Shell scripts only. **Proposal:** Admin action to load a clearly labelled demo dataset into a *non-production* tenant and to remove it. **Priority:** High. **Dependencies:** **BE** capability, security review, tenant-type flag; must refuse production tenants.
- **Acceptance:** Loading creates the labelled dataset; removal deletes only demo-labelled records; refused on a production tenant; fully audited.

### P13-091 — Contextual help and glossary tooltips · **P13-094 — Error catalogue**
- **Scope:** FE shared `HelpTip`, `AboutThisPage`; Docs for catalogue (see plan §6, §5). **Priority:** High / Medium. **Dependencies:** P13-090, P13-004.
- **Acceptance:** Each AI page has an About panel; terms listed in the plan have tooltips; each error code has a catalogue entry.

### P13-006 — Self-service password reset
- **Current:** Reset form says an operator must finish it. **Proposal:** Deliver reset link through the existing notification/delivery module. **Priority:** Medium. **Dependencies:** configured delivery provider; **BE**, authentication review.
- **Acceptance:** A user can reset without operator help; tokens expire and are single-use; rate limits preserved.

### P13-032 — Create agent from template wizard · P13-031 — Run timeline for requester
- **Priority:** Medium. **Scope:** FE over existing template/execution APIs. **Dependencies:** P13-030.
- **Acceptance:** A user with `agents.manage` creates a draft agent from a template in ≤ 4 steps; requester sees step status (running, waiting approval, done) without admin tabs.

---

## Wave 5 — Consistency and quality

| ID | Item | Priority | Dependencies | Acceptance (summary) |
|---|---|---|---|---|
| P13-100 | Shared `Tabs`, `DataTable`, `Notice`, `EmptyState`, `ConfirmDialog`, `PageHeader`; migrate AI pages gradually | Medium | none | New components have tests; at least three AI pages migrated with no behaviour change and existing tests passing |
| P13-101 | Replace `window.confirm` with `ConfirmDialog` | Low | P13-100 | No `window.confirm` in AI pages |
| P13-103 | Decide: merge or clearly differentiate the enterprise vs AI "Manufacturing & quality" and "Predictive intelligence" pages | Medium | product decision | One documented source of truth per capability; nav reflects it |
| P13-110 | Accessibility: tab roles, labelled inputs, focus management, visible focus, contrast check | Medium | P13-100 | Keyboard-only run of UC1 and UC8; automated a11y check added to CI |
| P13-111 | Responsive layouts for AI tables and tab strips (only one 980px breakpoint today) | Medium | P13-100 | Usable at 360 px width for Copilot, Knowledge and Approvals |
| P13-073 | Move Models/Features/Datasets tabs to an admin-only view | Medium | role flag | Plain users no longer see ML-operator tabs |
| P13-015 | Copilot starter prompts per role; reason field when approving assistant actions | Medium | none | Reason is sent instead of the hard-coded "Approved in Copilot" |
| P13-051 | "Compare with previous released revision" shortcut | Medium | P13-050 | One click yields a diff against the prior release |
| P13-062 | Supplier detail view (issues, inspections, predicted risk) | Medium | P13-040 | Supplier page joins the three sources; unauthorized data excluded |
| P13-112 | Page tests for the nine untested AI pages | Low | none | Each page has render, empty, error tests |
| P13-120 | Decide the fate of `apps/web-ai` stub (retire or integrate) | Low | product decision | Either removed from docs/deployment or promoted with a plan |

## Out of scope for Phase 13 (tracked elsewhere)

Production-readiness operations from `ai-platform/docs/audit/STAGES_1-6_GATE_CLOSURE_TRACKER.md` (live cluster rollout, backup off-site, alert delivery, role separation) remain open and are not usability items.
