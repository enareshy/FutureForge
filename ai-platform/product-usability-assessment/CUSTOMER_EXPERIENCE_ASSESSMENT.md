# Customer Experience Assessment

Phase 13, Task 1. Assessment only; no source was changed.
Evidence base: `web/src/App.jsx`, `web/src/pages/*`, `web/src/aiApi.js`, `web/src/styles.css`, `ai-platform/apps/ai-api/src/ai_api/security/permissions.py`, `ai-platform/docs/DEMO_PILOT.md`, `ai-platform/scripts/*`, and the repo `docs/` folder.
Tests were **not** re-run for this assessment; statements about behaviour come from reading the code, not from executing it.

## 1. What the customer actually gets

There are two frontends in the repo and only one is the product:

| Frontend | Location | Status |
|---|---|---|
| Helix console (React 18, JSX, Vite) | `web/src` | **The product.** Served by Express on one port. All 17 `Ai*Page.jsx` screens live here, under the "AI Platform" nav section, calling the FastAPI service through `/api/v1/ai` (`web/src/aiApi.js`). |
| `ai-platform/apps/web-ai` (React 19, TypeScript) | 1 page (`DashboardPage.tsx`) | A stub. It duplicates `AiDashboardPage` and is not what `DEMO_PILOT.md` demonstrates. It should not be presented to customers. |

The product is therefore one enterprise console (about 114 pages, 75 backend service modules) with an "AI Platform" section of 17 pages bolted into the same shell. The AI screens are functional but are built as technical consoles over the AI API, not as guided business workflows.

## 2. Customer journey A — first-time experience

| Question | Finding | Status |
|---|---|---|
| How does a customer access it? | Browser login page (`App.jsx:105`). Supports password, MFA code step, "forgot password". | Implemented and usable |
| What do they see after login? | `DashboardPage.jsx` (53 lines): titled **"Identity overview"** with six counters (orgs, users, groups, roles, permissions, audit events) and the subtitle "Reusable IAM fabric. Modules call POST /api/authorization/check …". | Implemented but wrong for a business user |
| Welcome / getting-started? | None found. No onboarding, tour, checklist, or help route exists (no match for welcome/getting-started/wizard/tour in `App.jsx` or `DashboardPage.jsx`; no `/help` route). | **Missing** |
| Can they understand available capabilities? | Only via the left nav (about 100 links in ~15 sections). The nav hides items by role and by deployment feature flag, but nothing explains what a module is for. | Partially implemented |
| Can they configure their organization? | Organizations, Users, Groups, Roles, Permissions, Tenants, Configuration, Metadata and "Migration & onboarding" pages all exist. | Implemented, but expert-oriented |
| Can an admin set users/roles/permissions without developers? | Pages exist. There is no guided "invite user → assign role → verify access" flow. | Implemented but difficult to use |
| Can they tell which modules are on? | `deployment` page and nav feature gating exist; a disabled module just disappears from the nav. | Partially implemented |
| Can they configure the **AI** platform alone? | Knowledge sources, upload, reindex, models and agent admin exist. Setup of the AI service itself (providers, API keys, database, pgvector, workers) is done through `.env`, Docker Compose, `make setup` and shell scripts (`ai-platform/scripts/*`). | **Requires Hiindsight/IT**; see CX-01 |

### Specific first-run problems found in code

1. **The login form is pre-filled with the default admin credentials.** `App.jsx:106-107` initialises `username` to `"admin"` and `password` to `"HelixAdmin!42"`. A customer sees (and can submit) the seeded super-admin password on the sign-in screen. This is both a usability and a security-posture problem. It needs a decision from the security owner and is logged as roadmap item P13-001.
2. **The landing page is an IAM statistics page**, so a Quality Engineer or Planner lands on "Identity overview" with no link to their work.
3. **No AI prerequisites check.** `AiDashboardPage` shows "AI API unavailable (…)" if the service is down (`AiDashboardPage.jsx:41`), but there is no guided diagnosis (which service, which setting, who to call).
4. **Demo data is script-only.** The demonstration scenario is created by `ai-platform/scripts/setup_demo_db.sh` and `seed_demo.py`, which need Postgres superuser access, Docker and Python 3.11. A customer administrator cannot load sample data from the UI.

## 3. Customer journey B — day-to-day experience

**Navigation.** `NAV_SECTIONS` (`App.jsx`) groups by role and gates by role/feature, which is a sound structure. Problems:

- Naming collisions: "Manufacturing & quality" and "Predictive intelligence" appear under **Engineering** (`/manufacturing-quality`, `/predictive-intelligence`) *and* under **AI Platform** (`/ai/manufacturing-quality`, `/ai/predictive`). Two search entries exist ("Search & discovery", "Enterprise search" plus "AI search & intelligence"). A customer cannot tell which one to use.
- "Models & providers" and "Experiments & models" are separate AI pages with overlapping names.
- The AI section has 17 flat links, mixing end-user tools (Copilot, search, agents) with operator tools (usage & cost, events, audit, evaluations, experiments). Only two are flagged admin-only.

**Dashboards.** The two dashboards are an IAM counter page and the "AI control plane" (`AiDashboardPage`, providers/features/models/usage). Neither answers a business question ("what needs my attention today?"). `My tasks & approvals` and `Inbox` exist under "My workspace" but are not surfaced on the landing page.

**Consistency.** Common building blocks are CSS classes (`panel-head`, `badge`, `btn ghost`, `notice`) rather than shared React components; only `ErrorBoundary`, `FormRenderer`, notification and audit panels are shared. Each AI page re-implements its own tab strip, table, filter and error handling. Large pages (Predictive 1,387 lines, Agent admin 1,193, Chat 972) carry this duplication.

**Forms and identifiers.** Several workflows require typing **numeric database IDs**:
- Quality impact: `Number(impactId)` from a text box (`AiManufacturingQualityPage.jsx:223-226`).
- Run a prediction: "A numeric subject id is required." (`AiPredictiveIntelligencePage.jsx:262-264`).
- Detail panels print `ID: {id}` as the primary identifier (graph, product, BOM).
A customer does not know the internal ID of a part or a supplier; these workflows need pickers.

**Feedback after actions.** Most AI pages show a `notice`/`error` string after an action (for example upload reports "Uploaded … — job #N status"), which is adequate. Destructive actions use `window.confirm` (for example archive entity), which is inconsistent with the rest of the UI.

**Accessibility and responsiveness.** `aria-*` attributes appear in only 4 of the ~135 page/component files, and there are 2 `title=` attributes across all pages. `styles.css` has a single responsive breakpoint (`@media (max-width: 980px)`). No evidence of keyboard-navigation or screen-reader testing. Tab strips are buttons without `role="tab"` semantics.

## 4. Overall verdict

| Dimension | Rating | Basis |
|---|---|---|
| Breadth of capability | Strong | 17 AI screens and ~95 enterprise screens, all route-wired. |
| Self-service onboarding | **Weak** | No welcome, no help, no sample-data load, setup is by shell script. |
| Business-user landing & dashboards | **Weak** | IAM stats page; AI dashboard is operator-oriented. |
| AI transparency (see AI doc sections in module matrix) | Moderate–good | Citations, insufficient-evidence state, confidence, "inferred" badges exist; numeric confidence is shown to 4 decimals with no explanation. |
| Consistency | Moderate | Shared CSS, but duplicated page logic and duplicated nav names. |
| Accessibility | Weak | Minimal ARIA, single breakpoint. |
| Test evidence for UI | Partial | 8 page-level `*.test.jsx` files exist in `web/src/pages`, all for AI pages (Chat, Knowledge, Search, Graph, Product/BOM, Manufacturing/Quality, Predictive, Agent admin). The other 9 AI pages (Dashboard, Agents, Jobs, Models, Experiments, Evaluations, Usage, Events, Audit) and the enterprise pages have no page test in that folder. |

## 5. What we did not verify

- We did not run the app in a browser for this assessment, so visual quality (spacing, colour contrast, rendering) is **not** assessed beyond reading CSS and JSX.
- Role-by-role behaviour (what a plain "User" sees on each AI page) was inferred from `permissions.py` and the nav flags, not exercised.
- No claim is made about AI answer quality; that depends on the configured model provider (the platform ships a mock provider; see `AiModelsPage`).
