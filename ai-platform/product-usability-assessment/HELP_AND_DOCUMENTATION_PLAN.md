# Help & Documentation Plan

## 1. Current state (evidence)

| Item | Finding |
|---|---|
| In-app help | **None.** No `/help` route in `web/src/App.jsx`; no help/tooltip components; 2 `title=` attributes across all pages; each page has a one-line `sub` caption. |
| Product documentation | `README.md` (install, run, env vars, feature overview — operator/developer oriented). `docs/` holds ~60 files named `*_DESIGN.md`, `*_API.md`, `*_OPERATIONS.md` (only one admin-related guide: `ORGANIZATION_ADMIN_DESIGN.md`). `ai-platform/docs/` holds architecture, API, security, deployment, troubleshooting, testing, rag and phase documents, plus `DEMO_PILOT.md`. |
| Audience | Every existing document targets engineers or operators. No end-user guide, no customer-administrator guide, no FAQ, no walkthrough for a business scenario. |
| Closest to customer-facing | `ai-platform/docs/DEMO_PILOT.md` (a scripted scenario) and `ai-platform/docs/troubleshooting.md` (operator troubleshooting; content not re-read for this plan). |

## 2. Recommended Help Centre structure

Single in-app route `/help` (new page), searchable, role-aware (hides admin topics from users who lack admin roles, using the same role data `App.jsx` already loads). Content is Markdown shipped with the web build and rendered with the existing `aiMarkdown.jsx` renderer, so no new dependency is needed.

```
Help Centre
├── 1. Getting started
│   ├── What the platform does (one page, with module map)
│   ├── Signing in, MFA, and changing your password
│   ├── Your workspace: tasks, inbox, approvals
│   └── 10-minute tour (sample data)
├── 2. Customer administrator guide
│   ├── Set up your organization (tenants, orgs)
│   ├── Add users, groups and roles — and which role unlocks which AI feature
│   ├── Turn on the AI platform: model provider, knowledge sources, workers
│   ├── Load sample data / import your own data
│   ├── Security: classification, access control, audit
│   └── Monitoring and health checks
├── 3. End-user guides (one per module, §3)
├── 4. Business walkthroughs (§4)
├── 5. Understanding AI results
│   ├── Citations and sources
│   ├── Confidence and "insufficient evidence"
│   ├── Predictions, scores, explanations, "rule-based" vs model-based
│   ├── "Recorded" vs "inferred" data
│   └── Approvals: what you are approving
├── 6. FAQ
└── 7. Troubleshooting and error explanations (§5)
```

## 3. Module guides required

Each guide: purpose · who uses it · prerequisites · step-by-step tasks · what the results mean · common problems. Sized to one page of tasks per screen tab.

| Module (screen) | Must cover (taken from the current UI) |
|---|---|
| Knowledge sources (`/ai/knowledge`) | Source vs document; kinds manual/file/url/object; classification levels; upload; indexing job states; reindex; delete. |
| Copilot / Chat (`/ai/chat`) | Plain chat vs grounded assistant; tasks; streaming; citations; insufficient evidence; approving assistant actions. |
| AI search (`/ai/search`) | What is searched, filters, saved searches, how it differs from `/search` and `/search/foundation`. |
| Agents (`/ai/agents`, admin) | Running an agent; reading results; feedback; admin: agents, tools, templates, executions, schedules, memory, monitoring, approvals; publish/immutability. |
| Knowledge graph (`/ai/graph`) | Entities, stable keys, digital thread, where-used, change impact, traceability, types; "inferred". |
| Product & BOM (`/ai/product`) | Items, revisions, BOMs, structure, compare, intelligence, quality, change impact. |
| Manufacturing & quality (`/ai/manufacturing-quality`) | Plants, processes, operations, quality issues, inspections, actions, suppliers, analytics kinds (`issues_by_product`, `defects_by_supplier`, `issue_trends`), repeat nonconformances, impact. |
| Predictive intelligence (`/ai/predictive`) | Prediction types, subject, observation window, scores, explanations, recommendations lifecycle, feedback; ML tabs for admins. |
| IAM / administration | User, group, role, permission, MFA, sessions; AI capability → permission code map (`ai_api/security/permissions.py`). |
| Integration, events, jobs | Where to see job status, dead letters, events, audit. |

## 4. Business walkthroughs (use the demo data)

Write each as 8–12 numbered steps with screenshots and expected results. Base them on the scenario already defined in `ai-platform/docs/DEMO_PILOT.md` so the numbers are reproducible.

1. Index documents and ask a question (UC1).
2. Find a product and read its structure (UC2).
3. Compare two BOM revisions (UC3).
4. Assess an engineering change across product, manufacturing and quality (UC4).
5. Find repeating quality issues (UC5).
6. Review a supplier's quality risk (UC6).
7. Read a predictive risk, its explanation and act on a recommendation (UC7).
8. Run a governed agent and approve its pending step (UC8).

Each walkthrough must state which steps need extra permissions and which parts are rule-based or inferred.

## 5. Error and troubleshooting content

Build an error catalogue keyed by the error `code` that the AI API already returns (`{ error: { code, message, details, request_id } }`, `web/src/aiApi.js`). For each code: plain explanation, likely cause, what the user can do, when to contact the administrator, what to quote (the request id). Enumerate the codes from `apps/ai-api/src/ai_api/api/errors.py` and `domain/errors.py` when writing; they were not listed in this assessment.
Also cover: "AI API unavailable" (dashboard), no provider/mock provider active, indexing job stuck, "insufficient evidence", agent waiting for approval, 403 because of missing permission.

## 6. How to integrate help into the application

1. **Help Centre page** (`/help`) and a "?" entry in the top bar and nav.
2. **Page-level "About this page"** collapsible panel under each H1 (replaces the one-line `sub`), with a "Read the full guide" link to the matching Help topic. One shared component.
3. **Field-level hints** beside unexplained fields: source kind, classification, observation window, prediction type, analytics kind, decision reason.
4. **Glossary tooltips** for: confidence, citation, insufficient evidence, inferred, rule-based, classification, stable key, lifecycle status.
5. **Empty-state actions** that say what to do next ("No sources yet — create your first knowledge source").
6. **Error panels** with a "What does this mean?" link to the catalogue entry for the error code.
7. **Setup checklist** on the admin Home linking to the matching admin-guide sections.
8. **Versioning:** help content lives in the repo next to the code, is reviewed in the same pull request as UI changes, and carries the product version.

## 7. Sample data guidance

- Today sample data is created by `ai-platform/scripts/setup_demo_db.sh` and `seed_demo.py` using a separate demo database; the data is synthetic and labelled `SYNTHETIC DEMO DATA - not a real customer record`.
- Customers need: a description of what the sample dataset contains (the pump/seal/bearing story), how to load it, how to remove it, and a clear warning not to load it into a production tenant.
- Loading from the UI would require a backend capability that does not exist today (see P13-093); until then document the script-based path for the administrator and state it needs Hiindsight or IT help.

## 8. Ownership and acceptance

- Content owner: product management with a domain reviewer for PLM/quality terminology.
- A guide is "done" when a person who did not build the module can complete its walkthrough using only the guide and the sample data.
- Track coverage in the roadmap items P13-090 to P13-094.
