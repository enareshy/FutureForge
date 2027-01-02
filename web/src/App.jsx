import React, { useCallback, useEffect, useRef, useState } from "react";
import { NavLink, Navigate, Route, Routes, useLocation, useNavigate } from "react-router-dom";
import { getToken, iam, personas as personasApi, setProcurementBase, setToken } from "./api.js";
import { menuCount, sentBackCounts } from "./quotes/sentBack.ts";
import NotificationBell from "./components/NotificationBell.jsx";
import ErrorBoundary from "./components/ErrorBoundary.jsx";
import LoginForm from "./components/LoginForm.jsx";
import EntitlementNotice from "./components/EntitlementNotice.jsx";
import { featureForPath, featureRoutes } from "./entitlements/model.js";
// Route-level code splitting: each page is loaded on demand so the initial
// bundle only contains the shell and the landing route instead of all 60+ admin
// modules.
const UsersPage = React.lazy(() => import("./pages/UsersPage.jsx"));
const UserDetailPage = React.lazy(() => import("./pages/UserDetailPage.jsx"));
const GroupsPage = React.lazy(() => import("./pages/GroupsPage.jsx"));
const PersonasPage = React.lazy(() => import("./pages/PersonasPage.jsx"));
import { CommandPalette } from "./ui/command-palette.tsx";
import { BarChart3, Boxes, CalendarClock, ChevronRight, Cog, Factory, FileText, Handshake, Home, Layers, LogOut, Moon, ShieldCheck, ShoppingCart, Sparkles, Sun, Users } from "lucide-react";

// One picture per menu section, so the menu reads at a glance instead of as a list of words.
const SECTION_ICONS = { "platform-admin": ShieldCheck, mydata: Home, engineering: Layers, production: Factory, procurement: ShoppingCart, advanced_planning: CalendarClock, sales: Handshake, analytics: BarChart3, ai: Sparkles, documents: FileText, jobs: Cog, admin: Users };
import { useTheme } from "./ui/theme.ts";
import { useViewMode } from "./ui/viewMode.ts";
import { PersonaHome } from "./ui/PersonaHome.tsx";
const GroupDetailPage = React.lazy(() => import("./pages/GroupDetailPage.jsx"));
const RolesPage = React.lazy(() => import("./pages/RolesPage.jsx"));
const RoleDetailPage = React.lazy(() => import("./pages/RoleDetailPage.jsx"));
const PolicyPage = React.lazy(() => import("./pages/PolicyPage.jsx"));
const AuditPage = React.lazy(() => import("./pages/AuditPage.jsx"));
const DashboardPage = React.lazy(() => import("./pages/DashboardPage.jsx"));
const PermissionsPage = React.lazy(() => import("./pages/PermissionsPage.jsx"));
const AuthorizationPage = React.lazy(() => import("./pages/AuthorizationPage.jsx"));
const SecurityModelPage = React.lazy(() => import("./pages/SecurityModelPage.jsx"));
const DataGovernancePage = React.lazy(() => import("./pages/DataGovernancePage.jsx"));
const DataCatalogPage = React.lazy(() => import("./pages/DataCatalogPage.jsx"));
const GlossaryPage = React.lazy(() => import("./pages/GlossaryPage.jsx"));
const DataLifecyclePage = React.lazy(() => import("./pages/DataLifecyclePage.jsx"));
const DataExchangePage = React.lazy(() => import("./pages/DataExchangePage.jsx"));
const MigrationPage = React.lazy(() => import("./pages/MigrationPage.jsx"));
const ClassificationPage = React.lazy(() => import("./pages/ClassificationPage.jsx"));
const BomPage = React.lazy(() => import("./pages/BomPage.jsx"));
const PdmPage = React.lazy(() => import("./pages/PdmPage.jsx"));
const ChangeManagementPage = React.lazy(() => import("./pages/ChangeManagementPage.jsx"));
const AccessManagementPage = React.lazy(() => import("./pages/AccessManagementPage.jsx"));
const RequirementsPage = React.lazy(() => import("./pages/RequirementsPage.jsx"));
const RequirementPdmPage = React.lazy(() => import("./pages/RequirementPdmPage.jsx"));
const RequirementManufacturingPage = React.lazy(() => import("./pages/RequirementManufacturingPage.jsx"));
const VerificationValidationPage = React.lazy(() => import("./pages/VerificationValidationPage.jsx"));
const ManufacturingQualityPage = React.lazy(() => import("./pages/ManufacturingQualityPage.jsx"));
const ShopFloorPage = React.lazy(() => import("./pages/ShopFloorPage.jsx"));
const ProductionBoardPage = React.lazy(() => import("./pages/ProductionBoardPage.jsx"));
const TracePage = React.lazy(() => import("./pages/TracePage.jsx"));
const StockPage = React.lazy(() => import("./pages/StockPage.jsx"));
const AnalyticsPage = React.lazy(() => import("./pages/AnalyticsPage.jsx"));
// the factory in 3D (D8 edit, D9 live, D10 simulate): its own chunks, loaded only on /factory
const FactoryPage = React.lazy(() => import("./factory3d/FactoryPage.jsx"));
const FactoryStructurePage = React.lazy(() => import("./pages/FactoryStructurePage.jsx"));
const HomeWorld = React.lazy(() => import("./game/HomeWorld.tsx").then((m) => ({ default: m.HomeWorld })));
const ControlRoom = React.lazy(() => import("./navigation/ControlRoom.tsx").then((m) => ({ default: m.ControlRoom })));
const AllApps = React.lazy(() => import("./navigation/ControlRoom.tsx").then((m) => ({ default: m.AllApps })));
const MePage = React.lazy(() => import("./game/MePage.tsx").then((m) => ({ default: m.MePage })));
const TeamPage = React.lazy(() => import("./game/MePage.tsx").then((m) => ({ default: m.TeamPage })));
const OrderRoadPage = React.lazy(() => import("./game/OrderRoad.tsx").then((m) => ({ default: m.OrderRoadPage })));
const OrdersPage = React.lazy(() => import("./game/OrderRoad.tsx").then((m) => ({ default: m.OrdersPage })));
const EventPage = React.lazy(() => import("./game/EventPage.tsx").then((m) => ({ default: m.EventPage })));
const QuestsPage = React.lazy(() => import("./quests/QuestsPage.tsx").then((m) => ({ default: m.QuestsPage })));
const SamplePanel = React.lazy(() => import("./missions/SamplePanel.tsx").then((m) => ({ default: m.SamplePanel })));
const DailyMissions = React.lazy(() => import("./missions/DailyMissions.tsx").then((m) => ({ default: m.DailyMissions })));
const ControlTower = React.lazy(() => import("./controltower/ControlTower.tsx").then((m) => ({ default: m.ControlTower })));
const EngineeringView = React.lazy(() => import("./controltower/EngineeringView.tsx").then((m) => ({ default: m.EngineeringView })));
const ServicePage = React.lazy(() => import("./pages/ServicePage.jsx"));
const DispatchPage = React.lazy(() => import("./pages/DispatchPage.jsx"));
const ProcurementPage = React.lazy(() => import("./pages/ProcurementPage.jsx"));
const ProcurementVendorsPage = React.lazy(() => import("./pages/ProcurementVendorsPage.jsx"));
const ProcurementInvoicesPage = React.lazy(() => import("./pages/ProcurementInvoicesPage.jsx"));
const ProcurementSourcesPage = React.lazy(() => import("./pages/ProcurementSourcesPage.jsx"));
const ProcurementPortalPage = React.lazy(() => import("./pages/ProcurementPortalPage.jsx"));
const ProcurementAnalyticsPage = React.lazy(() => import("./pages/ProcurementAnalyticsPage.jsx"));
const ProcurementReceivingPage = React.lazy(() => import("./pages/ProcurementReceivingPage.jsx"));
const ProcurementOrdersPage = React.lazy(() => import("./pages/ProcurementOrdersPage.jsx"));
const ProcurementContractsPage = React.lazy(() => import("./pages/ProcurementContractsPage.jsx"));
const ProcurementRequisitionsPage = React.lazy(() => import("./pages/ProcurementRequisitionsPage.jsx"));
const ProcurementApprovalSetupPage = React.lazy(() => import("./pages/ProcurementApprovalSetupPage.jsx"));
const ProcurementSetupPage = React.lazy(() => import("./pages/ProcurementSetupPage.jsx"));
const AdvancedPlanningWorkbenchPage = React.lazy(() => import("./pages/AdvancedPlanningWorkbenchPage.jsx"));
const AdvancedPlanningDemandPage = React.lazy(() => import("./pages/AdvancedPlanningDemandPage.jsx"));
import { LiveAlerts } from "./live/LiveAlerts.tsx";
const AlertCentre = React.lazy(() => import("./live/AlertCentre.tsx").then((m) => ({ default: m.AlertCentre })));
const BuyingList = React.lazy(() => import("./procurement/BuyingList.tsx").then((m) => ({ default: m.BuyingList })));
const Dock = React.lazy(() => import("./procurement/Dock.tsx").then((m) => ({ default: m.Dock })));
const PlanPreviews = React.lazy(() => import("./planning/PlanPreviews.tsx").then((m) => ({ default: m.PlanPreviews })));
const PlanInputs = React.lazy(() => import("./planning/PlanInputs.tsx").then((m) => ({ default: m.PlanInputs })));
const QuoteList = React.lazy(() => import("./quotes/QuoteList.tsx").then((m) => ({ default: m.QuoteList })));
const QuoteBuilder = React.lazy(() => import("./quotes/QuoteBuilder.tsx").then((m) => ({ default: m.QuoteBuilder })));
const ProjectList = React.lazy(() => import("./projects/ProjectList.tsx").then((m) => ({ default: m.ProjectList })));
const ProjectPage = React.lazy(() => import("./projects/ProjectPage.tsx").then((m) => ({ default: m.ProjectPage })));
const AdvancedPlanningForecastPage = React.lazy(() => import("./pages/AdvancedPlanningForecastPage.jsx"));
const AdvancedPlanningOrdersPage = React.lazy(() => import("./pages/AdvancedPlanningOrdersPage.jsx"));
const AdvancedPlanningSettingsPage = React.lazy(() => import("./pages/AdvancedPlanningSettingsPage.jsx"));
const ProcurementSettingsPage = React.lazy(() => import("./pages/ProcurementSettingsPage.jsx"));
const OperatorsPage = React.lazy(() => import("./pages/OperatorsPage.jsx"));
const AssignJobsPage = React.lazy(() => import("./pages/AssignJobsPage.jsx"));
const PlansPage = React.lazy(() => import("./pages/PlansPage.jsx"));
const SetupPage = React.lazy(() => import("./pages/SetupPage.jsx"));
const SchedulePage = React.lazy(() => import("./pages/SchedulePage.jsx"));
const PredictiveIntelligencePage = React.lazy(() => import("./pages/PredictiveIntelligencePage.jsx"));
const DigitalThreadPage = React.lazy(() => import("./pages/DigitalThreadPage.jsx"));
const TraceabilityPage = React.lazy(() => import("./pages/TraceabilityPage.jsx"));
const StandardsExchangePage = React.lazy(() => import("./pages/StandardsExchangePage.jsx"));
const ReportingAnalyticsPage = React.lazy(() => import("./pages/ReportingAnalyticsPage.jsx"));
const DataObservabilityPage = React.lazy(() => import("./pages/DataObservabilityPage.jsx"));
const OrganizationsPage = React.lazy(() => import("./pages/OrganizationsPage.jsx"));
const OrganizationDetailPage = React.lazy(() => import("./pages/OrganizationDetailPage.jsx"));
const PlatformPage = React.lazy(() => import("./pages/PlatformPage.jsx"));
const DeploymentPage = React.lazy(() => import("./pages/DeploymentPage.jsx"));
const RegistryAdminPage = React.lazy(() => import("./pages/RegistryAdminPage.jsx"));
const TenantsPage = React.lazy(() => import("./pages/TenantsPage.jsx"));
const ConfigurationPage = React.lazy(() => import("./pages/ConfigurationPage.jsx"));
const MetadataPage = React.lazy(() => import("./pages/MetadataPage.jsx"));
const PropertiesAdminPage = React.lazy(() => import("./pages/PropertiesAdminPage.jsx"));
const ObjectsPage = React.lazy(() => import("./pages/ObjectsPage.jsx"));
const ObjectDetailPage = React.lazy(() => import("./pages/ObjectDetailPage.jsx"));
const RelationshipTypesPage = React.lazy(() => import("./pages/RelationshipTypesPage.jsx"));
const LifecyclePage = React.lazy(() => import("./pages/LifecyclePage.jsx"));
const WorkflowPage = React.lazy(() => import("./pages/WorkflowPage.jsx"));
const ExplorerPage = React.lazy(() => import("./pages/ExplorerPage.jsx"));
const NotificationsPage = React.lazy(() => import("./pages/NotificationsPage.jsx"));
const NotificationAdminPage = React.lazy(() => import("./pages/NotificationAdminPage.jsx"));
const DeliveryAdminPage = React.lazy(() => import("./pages/DeliveryAdminPage.jsx"));
const JobsDashboardPage = React.lazy(() => import("./pages/JobsDashboardPage.jsx"));
const JobsPage = React.lazy(() => import("./pages/JobsPage.jsx"));
const JobDetailPage = React.lazy(() => import("./pages/JobDetailPage.jsx"));
const JobTypesPage = React.lazy(() => import("./pages/JobTypesPage.jsx"));
const JobQueuesPage = React.lazy(() => import("./pages/JobQueuesPage.jsx"));
const JobSchedulesPage = React.lazy(() => import("./pages/JobSchedulesPage.jsx"));
const JobWorkersPage = React.lazy(() => import("./pages/JobWorkersPage.jsx"));
const JobExecutionPage = React.lazy(() => import("./pages/JobExecutionPage.jsx"));
const JobDeadLetterPage = React.lazy(() => import("./pages/JobDeadLetterPage.jsx"));
const AuthenticationPage = React.lazy(() => import("./pages/AuthenticationPage.jsx"));
const SessionsPage = React.lazy(() => import("./pages/SessionsPage.jsx"));
const MfaPage = React.lazy(() => import("./pages/MfaPage.jsx"));
const AccountPage = React.lazy(() => import("./pages/AccountPage.jsx"));
const FilesPage = React.lazy(() => import("./pages/FilesPage.jsx"));
const FileDetailPage = React.lazy(() => import("./pages/FileDetailPage.jsx"));
const FileAdminPage = React.lazy(() => import("./pages/FileAdminPage.jsx"));
const ContentPage = React.lazy(() => import("./pages/ContentPage.jsx"));
const ContentAdminPage = React.lazy(() => import("./pages/ContentAdminPage.jsx"));
const SearchPage = React.lazy(() => import("./pages/SearchPage.jsx"));
const SearchFoundationPage = React.lazy(() => import("./pages/SearchFoundationPage.jsx"));
const SearchAdminPage = React.lazy(() => import("./pages/SearchAdminPage.jsx"));
const IntegrationPage = React.lazy(() => import("./pages/IntegrationPage.jsx"));
const EventsPage = React.lazy(() => import("./pages/EventsPage.jsx"));
const NumberingPage = React.lazy(() => import("./pages/NumberingPage.jsx"));
const VersioningPage = React.lazy(() => import("./pages/VersioningPage.jsx"));
const ReferenceDataPage = React.lazy(() => import("./pages/ReferenceDataPage.jsx"));
const AiDashboardPage = React.lazy(() => import("./pages/AiDashboardPage.jsx"));
const AiChatPage = React.lazy(() => import("./pages/AiChatPage.jsx"));
const AiKnowledgePage = React.lazy(() => import("./pages/AiKnowledgePage.jsx"));
const AiJobsPage = React.lazy(() => import("./pages/AiJobsPage.jsx"));
const AiAgentsPage = React.lazy(() => import("./pages/AiAgentsPage.jsx"));
const AiAgentAdminPage = React.lazy(() => import("./pages/AiAgentAdminPage.jsx"));
const AiKnowledgeGraphPage = React.lazy(() => import("./pages/AiKnowledgeGraphPage.jsx"));
const AiProductBomPage = React.lazy(() => import("./pages/AiProductBomPage.jsx"));
const AiManufacturingQualityPage = React.lazy(() =>
  import("./pages/AiManufacturingQualityPage.jsx"),
);
const AiPredictiveIntelligencePage = React.lazy(() =>
  import("./pages/AiPredictiveIntelligencePage.jsx"),
);
const AiModelsPage = React.lazy(() => import("./pages/AiModelsPage.jsx"));
const AiEvaluationsPage = React.lazy(() => import("./pages/AiEvaluationsPage.jsx"));
const AiExperimentsPage = React.lazy(() => import("./pages/AiExperimentsPage.jsx"));
const AiUsagePage = React.lazy(() => import("./pages/AiUsagePage.jsx"));
const AiEventsPage = React.lazy(() => import("./pages/AiEventsPage.jsx"));
const AiAuditPage = React.lazy(() => import("./pages/AiAuditPage.jsx"));
const AiSearchPage = React.lazy(() => import("./pages/AiSearchPage.jsx"));
const OnboardingPage = React.lazy(() => import("./pages/OnboardingPage.jsx"));
const MyWorkPage = React.lazy(() => import("./pages/MyWorkPage.jsx"));
const EditionPage = React.lazy(() => import("./pages/EditionPage.jsx"));
const ManufacturingWorkspacePage = React.lazy(() => import("./pages/ManufacturingWorkspacePage.jsx"));
const QualityWorkspacePage = React.lazy(() => import("./pages/QualityWorkspacePage.jsx"));

// Left navigation, organized by role rather than as one flat "Platform" wall:
//
// - `platform: true`   -> Super Admin only (platform.admin role). Tenant
//   creation/entitlement. Structurally invisible to Admin/User: it's its own
//   top-level section, and a section with zero visible items renders nothing.
// - `platformOrAdmin: true` -> Admin only (iam.admin role, tenant-scoped) or
//   Super Admin. True configuration/admin surfaces a plain business user
//   never needs.
// - `resources: [...]` -> offered only to someone whose roles and groups let
//   them read at least one of these resources, or something inside one
//   (GET /api/workspace/readable). So each person's menu holds the pages of
//   their own roles, in the classic view as in the factory view. The
//   backend's own `can(resource, action)` check still enforces access on
//   every page and API; the menu only stops offering what would be refused.
// - `aiPermissions: [...]` -> the AI service's pages: offered only to someone
//   holding one of these permissions by the AI service's own rule (the
//   exact permission, a wildcard, or the platform administrator's).
// - no flag -> everyone, including plain Users.
const NAV_SECTIONS = [
  {
    key: "platform-admin",
    label: "Platform administration",
    scope: "Whole deployment - applies to every tenant",
    items: [
      { to: "/tenants", label: "Tenants", platform: true },
      { to: "/platform", label: "Platform properties", platform: true },
      { to: "/deployment", label: "Deployment & editions", platform: true },
    ],
  },
  {
    key: "mydata",
    label: "My workspace",
    items: [
      { to: "/", label: "Overview", end: true },
      { to: "/my-work", label: "My work", end: true },
      { to: "/quests", label: "Quests", end: true },
      { to: "/orders", label: "Orders", end: true },
      { to: "/me", label: "Me", end: true },
      { to: "/control-room", label: "Control room", end: true, platformOrAdmin: true },
      { to: "/onboarding", label: "Getting started", platformOrAdmin: true },
      { to: "/explorer", label: "Data explorer", resources: ["iam.objects", "iam.records"] },
      { to: "/objects", label: "Business objects", resources: ["iam.objects"] },
      { to: "/workflows", label: "My tasks & approvals", end: true, resources: ["iam.workflow", "iam.lifecycle.approvals"] },
      { to: "/notifications", label: "Inbox", end: true, resources: ["iam.notifications"] },
      { to: "/edition", label: "Edition & features", end: true },
    ],
  },
  {
    key: "engineering",
    label: "Engineering",
    items: [
      { to: "/pdm", label: "Product data (PDM)", feature: "pdm", resources: ["iam.pdm"] },
      { to: "/requirements", label: "Requirements manager", feature: "requirements", resources: ["iam.requirements"] },
      { to: "/requirement-pdm", label: "Requirement / PDM", feature: "requirement_pdm", resources: ["iam.requirement-pdm"] },
      { to: "/requirement-manufacturing", label: "Requirement / Manufacturing", feature: "requirement_manufacturing", resources: ["iam.requirement-manufacturing"] },
      { to: "/verification-validation", label: "Verification & validation", feature: "verification_validation", resources: ["iam.verification-validation"] },
      { to: "/manufacturing", label: "Manufacturing workspace", feature: "requirement_manufacturing", capabilities: ["requirement_manufacturing"], resources: ["iam.requirement-manufacturing"] },
      { to: "/quality", label: "Quality workspace", feature: "manufacturing_quality", capabilities: ["mfq", "mfq_metrics", "mfq_issues", "mfq_inspections", "mfq_actions"], resources: ["iam.manufacturing-quality"] },
      { to: "/manufacturing-quality", label: "Manufacturing & quality", feature: "manufacturing_quality", resources: ["iam.manufacturing-quality"] },
      { to: "/predictive-intelligence", label: "Predictive intelligence", feature: "predictive_intelligence", resources: ["iam.predictive-intelligence"] },
      { to: "/bom", label: "Bill of materials", feature: "bom", resources: ["iam.bom"] },
      { to: "/change", label: "Change management", feature: "change_management", resources: ["iam.change"] },
      { to: "/classification", label: "Classification", feature: "classification", resources: ["iam.classification"] },
      { to: "/digital-thread", label: "Digital thread", feature: "digital_thread", resources: ["iam.thread"] },
      { to: "/traceability", label: "Traceability engine", feature: "digital_thread", resources: ["iam.thread"] },
      { to: "/standards-exchange", label: "Standards & exchange", feature: "standards_exchange", resources: ["iam.exchange"] },
    ],
  },
  {
    key: "production",
    label: "Production",
    items: [
      { to: "/production", label: "Work orders", feature: "mes_core", resources: ["iam.mes-core.work-orders"] },
      { to: "/schedule", label: "Schedule", feature: "mes_core", resources: ["iam.mes-core.work-orders", "iam.mes-core.planning"] },
      { to: "/shop-floor", label: "Shop floor", feature: "mes_core", resources: ["iam.mes-core.execution"] },
      { to: "/trace", label: "Trace", feature: "mes_core", resources: ["iam.mes-core.tracking", "iam.mes-core.identities"] },
      { to: "/stock", label: "Stock", feature: "mes_core", resources: ["iam.mes-core.inventory", "iam.mes-core.material-requests"] },
      { to: "/analytics", label: "Analytics", feature: "mes_core", resources: ["iam.mes-core.overview"] },
      { to: "/factory", label: "Factory", feature: "mes_core", end: true, resources: ["iam.mes-core.factory", "iam.mes-core.resources", "iam.mes-core.execution", "iam.mes-core.overview"] },
      { to: "/factory/structure", label: "Factory structure", feature: "mes_core", resources: ["iam.mes-core.factory", "iam.mes-core.layout"] },
      { to: "/plans", label: "Plans", feature: "mes_core", resources: ["iam.mes-core.plans"] },
      { to: "/mes-setup", label: "Setup", feature: "mes_core", resources: ["iam.mes-core.admin"] },
      { to: "/dispatch", label: "Dispatch", feature: "mes_core", resources: ["iam.mes-core.dispatch"] },
      { to: "/service", label: "Service", feature: "mes_core", resources: ["iam.mes-core.service"] },
      { to: "/operators", label: "Operators", feature: "mes_core", resources: ["iam.mes-core.execution", "iam.mes-core.resources"] },
      { to: "/assign-jobs", label: "Assign jobs", feature: "mes_core", resources: ["iam.mes-core.work-orders"] },
    ],
  },
  {
    key: "procurement",
    label: "Procurement",
    items: [
      // Sourcing and agreements stay open to a customer that has only MES core (they were part of it before the module existed).
      { to: "/procurement", label: "Sourcing & agreements", end: true, anyFeature: ["procurement", "mes_core"], resources: ["iam.procurement.sourcing", "iam.procurement.agreements", "iam.procurement.vendors", "iam.procurement.receipts", "iam.mes-core.procurement"] },
      { to: "/procurement/buying-list", label: "Buying list", feature: "procurement", resources: ["iam.procurement.requisitions", "iam.procurement.orders"] },
      { to: "/procurement/dock", label: "Receiving dock", feature: "procurement", resources: ["iam.procurement.receipts", "iam.procurement.inspection"] },
      { to: "/procurement/requisitions", label: "Requisitions", feature: "procurement", resources: ["iam.procurement.requisitions", "iam.procurement.requisition-approval"] },
      { to: "/procurement/proposals", label: "Reorders & changes", feature: "procurement", resources: ["iam.procurement.orders", "iam.procurement.sourcing"] },
      { to: "/procurement/orders", label: "Purchase orders", feature: "procurement", resources: ["iam.procurement.orders", "iam.procurement.order-approval"] },
      { to: "/procurement/receiving", label: "Receiving & inspection", feature: "procurement", resources: ["iam.procurement.receipts", "iam.procurement.inspection", "iam.procurement.returns"] },
      { to: "/procurement/invoices", label: "Invoices", feature: "procurement", resources: ["iam.procurement.invoices"] },
      { to: "/procurement/analytics", label: "Analytics & scorecards", feature: "procurement", resources: ["iam.procurement.analytics"] },
      { to: "/procurement/contracts", label: "Contracts & catalogue", feature: "procurement", resources: ["iam.procurement.agreements"] },
      { to: "/procurement/vendors", label: "Vendors", feature: "procurement", resources: ["iam.procurement.vendors", "iam.procurement.vendor-approval"] },
      { to: "/procurement/portal", label: "Supplier portal", feature: "procurement", resources: ["iam.procurement.vendor-portal"] },
      { to: "/procurement/setup", label: "Setup guide", feature: "procurement", resources: ["iam.procurement.admin"] },
      { to: "/procurement/approval-setup", label: "Approval setup", feature: "procurement", resources: ["iam.procurement.admin"] },
      { to: "/procurement/settings", label: "Settings", feature: "procurement", resources: ["iam.procurement.admin"] },
    ],
  },
  {
    key: "advanced_planning",
    label: "Advanced planning",
    items: [
      { to: "/planning/workbench", label: "Planning workbench", feature: "advanced_planning", resources: ["iam.advanced-planning.runs", "iam.advanced-planning.overview"] },
      { to: "/planning/demand", label: "Customer demand", feature: "advanced_planning", resources: ["iam.advanced-planning.demand"] },
      { to: "/planning/forecast", label: "Forecast", feature: "advanced_planning", resources: ["iam.advanced-planning.demand"] },
      { to: "/planning/previews", label: "Plan previews", feature: "advanced_planning", resources: ["iam.advanced-planning.previews"] },
      { to: "/factory?mode=simulate", label: "Factory simulation", feature: "advanced_planning", resources: ["iam.advanced-planning.previews", "iam.advanced-planning.runs"] },
      { to: "/control-tower", label: "Control tower", feature: "advanced_planning", resources: ["iam.advanced-planning"] },
      { to: "/control-tower/engineering", label: "Engineering view", feature: "advanced_planning", resources: ["iam.advanced-planning"] },
      { to: "/planning/alerts", label: "Plan alerts", feature: "advanced_planning", resources: ["iam.advanced-planning.overview"] },
      { to: "/planning/inputs", label: "Planning inputs", feature: "advanced_planning", resources: ["iam.advanced-planning.parameters"] },
      { to: "/planning/orders", label: "Planned orders", feature: "advanced_planning", resources: ["iam.advanced-planning.runs", "iam.advanced-planning.release", "iam.advanced-planning.commit"] },
      { to: "/planning/settings", label: "Planning settings", feature: "advanced_planning", resources: ["iam.advanced-planning.settings", "iam.advanced-planning.admin"] },
    ],
  },
  {
    key: "sales",
    label: "Sales",
    items: [
      { to: "/projects", label: "Projects", feature: "projects", resources: ["iam.projects"] },
      { to: "/quotes", label: "Quotes", feature: "sales", resources: ["iam.sales"], count: "quotesSentBack" },
    ],
  },
  {
    key: "analytics",
    label: "Analytics & search",
    items: [
      { to: "/search", label: "Search & discovery", end: true, resources: ["iam.search"] },
      { to: "/search/foundation", label: "Enterprise search", resources: ["iam.search"] },
      { to: "/reporting", label: "Reporting & analytics", feature: "reporting", resources: ["iam.reporting"] },
    ],
  },
  {
    key: "ai",
    label: "AI Platform",
    items: [
      { to: "/ai", label: "AI dashboard", end: true, aiPermissions: ["ai.platform:read"] },
      { to: "/ai/chat", label: "Enterprise Copilot", aiPermissions: ["ai.chat:execute"] },
      { to: "/ai/search", label: "AI search & intelligence", aiPermissions: ["ai.retrieval:execute"] },
      { to: "/ai/knowledge", label: "Knowledge sources", aiPermissions: ["ai.knowledge:read", "iam.graph.entities:read"] },
      { to: "/ai/jobs", label: "Indexing jobs", aiPermissions: ["ai.knowledge:read"] },
      { to: "/ai/agents", label: "Agents", aiPermissions: ["ai.agents:read"] },
      { to: "/ai/agents/admin", label: "Agent platform", aiPermissions: ["ai.agents:update", "ai.agent_tools:update", "ai.agent_approvals:read"] },
      { to: "/ai/graph", label: "Knowledge graph", aiPermissions: ["iam.graph.entities:read"] },
      { to: "/ai/product", label: "Product & BOM", aiPermissions: ["iam.pdm.items:read", "iam.bom.boms:read"] },
      { to: "/ai/manufacturing-quality", label: "Manufacturing & Quality", aiPermissions: ["iam.manufacturing-quality.manufacturing:read", "iam.manufacturing-quality.quality:read"] },
      { to: "/ai/predictive", label: "Predictive intelligence", aiPermissions: ["iam.predictive-intelligence.predictions:read"] },
      { to: "/ai/models", label: "Models & providers", aiPermissions: ["ai.platform:read"] },
      { to: "/ai/experiments", label: "Experiments & models", aiPermissions: ["ai.ml:read"] },
      { to: "/ai/evaluations", label: "Evaluation & feedback", aiPermissions: ["ai.ml:read", "ai.feedback:read"] },
      { to: "/ai/usage", label: "Usage & cost", aiPermissions: ["ai.usage:read"] },
      { to: "/ai/events", label: "Events & observability", platformOrAdmin: true, aiPermissions: ["ai.audit:read"] },
      { to: "/ai/audit", label: "AI audit log", platformOrAdmin: true, aiPermissions: ["ai.audit:read"] },
    ],
  },
  {
    key: "documents",
    label: "Documents",
    items: [
      { to: "/files", label: "File browser", end: true, resources: ["iam.files"] },
      { to: "/content", label: "Content library", end: true, resources: ["iam.content"] },
    ],
  },
  {
    key: "jobs",
    label: "Jobs & operations",
    items: [
      { to: "/jobs", label: "Job dashboard", end: true, resources: ["iam.jobs"] },
      { to: "/jobs/list", label: "Jobs", resources: ["iam.jobs"] },
      { to: "/jobs/execution", label: "Execution", resources: ["iam.jobs"] },
      { to: "/jobs/workers", label: "Workers", resources: ["iam.jobs"] },
      { to: "/jobs/dead-letter", label: "Dead letters", resources: ["iam.jobs"] },
    ],
  },
  // Every configuration/governance surface an Admin (iam.admin) or Super Admin
  // needs, consolidated under one "Admin" menu instead of six separate
  // top-level sections. Invisible to plain Users, same as before — only the
  // grouping changed, not who can see it.
  {
    key: "admin",
    label: "Organization administration",
    scope: "The current tenant only",
    groups: [
      {
        // Offered only in the sample company (the server says which customer that is); the page itself also refuses anywhere else.
        key: "admin-sample",
        label: "Sample company",
        items: [{ to: "/sample-panel", label: "Sample company panel", platformOrAdmin: true, sampleOnly: true }],
      },
      {
        key: "admin-identity",
        label: "Identity",
        items: [
          { to: "/users", label: "Users", platformOrAdmin: true },
          { to: "/groups", label: "Groups", platformOrAdmin: true },
          { to: "/roles", label: "Roles", platformOrAdmin: true },
          { to: "/access", label: "Access management", platformOrAdmin: true },
          { to: "/permissions", label: "Permissions", platformOrAdmin: true },
          { to: "/authorization", label: "Authorization", platformOrAdmin: true },
          { to: "/security", label: "Data security", platformOrAdmin: true },
          { to: "/authentication", label: "Auth providers", platformOrAdmin: true },
          { to: "/policy", label: "Password policy", platformOrAdmin: true },
          { to: "/sessions", label: "Sessions", platformOrAdmin: true },
          { to: "/mfa", label: "MFA", platformOrAdmin: true },
        ],
      },
      {
        key: "admin-configuration",
        label: "Configuration",
        items: [
          { to: "/organizations", label: "Org structure", platformOrAdmin: true },
          { to: "/configuration", label: "Scoped config", platformOrAdmin: true },
          { to: "/metadata", label: "Metadata", platformOrAdmin: true },
          { to: "/properties", label: "Custom properties", platformOrAdmin: true },
          { to: "/personas", label: "People & roles", platformOrAdmin: true },
          { to: "/registry", label: "Types & lifecycles", platformOrAdmin: true },
          { to: "/relationship-types", label: "Relationship types", platformOrAdmin: true },
          { to: "/lifecycles", label: "Lifecycles", platformOrAdmin: true },
          { to: "/workflows/templates", label: "Workflow Engine", platformOrAdmin: true },
          { to: "/numbering", label: "Numbering service", platformOrAdmin: true },
          { to: "/versioning", label: "Effectivity & versioning", platformOrAdmin: true },
          { to: "/files/admin", label: "File administration", platformOrAdmin: true },
          { to: "/content/admin", label: "Content administration", platformOrAdmin: true },
          { to: "/search/admin", label: "Search administration", platformOrAdmin: true },
        ],
      },
      {
        key: "admin-governance",
        label: "Governance",
        items: [
          { to: "/audit", label: "Audit log", platformOrAdmin: true },
          { to: "/data-governance", label: "Governance & quality", platformOrAdmin: true, feature: "data_governance" },
          { to: "/data-catalog", label: "Catalog registry", platformOrAdmin: true, feature: "data_catalog" },
          { to: "/glossary", label: "Business glossary", platformOrAdmin: true, feature: "data_catalog" },
          { to: "/data-lifecycle", label: "Lifecycle & archival", platformOrAdmin: true, feature: "data_lifecycle" },
          { to: "/reference-data", label: "Enterprise reference data", platformOrAdmin: true, feature: "reference_data" },
        ],
      },
      {
        key: "admin-exchange",
        label: "Exchange",
        items: [
          { to: "/data-exchange", label: "Import & export", platformOrAdmin: true, feature: "data_exchange" },
          { to: "/migration", label: "Migration & onboarding", platformOrAdmin: true, feature: "migration" },
        ],
      },
      {
        key: "admin-integration",
        label: "Integration",
        items: [
          { to: "/integration", label: "Integration hub", platformOrAdmin: true, feature: "integration" },
          { to: "/events", label: "Event framework", platformOrAdmin: true, feature: "events" },
        ],
      },
      {
        key: "admin-communication",
        label: "Communication",
        items: [
          { to: "/notifications/admin", label: "Notification admin", platformOrAdmin: true },
          { to: "/delivery/admin", label: "Delivery services", platformOrAdmin: true },
        ],
      },
      {
        key: "admin-operations",
        label: "Operations",
        items: [
          { to: "/jobs/queues", label: "Job queues", platformOrAdmin: true },
          { to: "/jobs/schedules", label: "Job schedules", platformOrAdmin: true },
          { to: "/jobs/admin", label: "Job types", platformOrAdmin: true },
          { to: "/observability", label: "Data observability", platformOrAdmin: true, feature: "observability" },
        ],
      },
    ],
  },
];

// Explains a module the deployment is not entitled to when someone reaches it directly (a bookmark or
// a typed address). It only decides what to *say*: the module's API enforces the entitlement itself.
// The rule matches the navigation's: only an explicit "false" counts, so missing data shows the page
// and lets the API answer.
const FEATURE_ROUTES = featureRoutes(NAV_SECTIONS);
// Every resource and AI permission the menu entries name, asked about once per person.
const MENU_ITEMS = NAV_SECTIONS.flatMap((section) => [...(section.items || []), ...(section.groups || []).flatMap((g) => g.items || [])]);
const MENU_RESOURCES = [...new Set(MENU_ITEMS.flatMap((item) => item.resources || []))];
const MENU_AI_PERMISSIONS = [...new Set(MENU_ITEMS.flatMap((item) => item.aiPermissions || []))];
// An entry is offered when the person may read one of its resources and holds one of its AI permissions; what the server did not judge (not
// loaded, or not on this installation) does not hide it, and each page still checks access itself.
const noneOf = (codes, answers) => Boolean(codes && answers) && codes.every((c) => answers[c] === false);
const mayOpen = (item, menu) => !menu || (!noneOf(item.resources, menu.readable) && !noneOf(item.aiPermissions, menu.permissions));
function EntitlementGate({ deployment, children }) {
  const { pathname } = useLocation();
  const feature = featureForPath(pathname, FEATURE_ROUTES);
  if (feature && deployment?.features?.[feature] === false) return <EntitlementNotice feature={feature} />;
  return children;
}

// The one left menu of both views (the factory view and the classic view): the pages the person's roles may open. The factory view keeps its own colours
// (the dark game look, which the 3D home is drawn in) and its 3D home; the classic view keeps its own light or dark choice.
/** The screens made with the design system (the factory home, quests, orders, Me): its plain buttons and lists, inside the one shell. */
function NewScreen({ children }) {
  return <div className="ui-shell bg-transparent">{children}</div>;
}

function Shell({ me, access, tenant, tenants, deployment, brand, sample, readable, onSwitch, onLogout, onAllApps, view = "classic", onOtherView, children }) {
  const location = useLocation();
  const roles = access?.roles || [];
  const canPlatform = roles.some((r) => r.code === "platform.admin");
  const canMetadata = canPlatform || roles.some((r) => r.code === "iam.admin");
  const features = deployment?.features || null;
  // What the server says this user can open (GET /api/workspace). Used only to decide which menu entries
  // to offer; unknown (not loaded or failed) offers them, and each page and API still enforces access.
  const [caps, setCaps] = useState(null);
  useEffect(() => {
    let live = true;
    iam.workspace().then((res) => live && setCaps(res?.capabilities || null)).catch(() => live && setCaps(null));
    return () => {
      live = false;
    };
  }, [me?.id]);

  const visible = (item) => {
    if (item.capabilities && caps && !item.capabilities.some((c) => caps[c])) return false;
    if (!mayOpen(item, readable)) return false;
    if (item.platform && !canPlatform) return false;
    if (item.platformOrAdmin && !canMetadata) return false;
    if (item.sampleOnly && !sample) return false;
    if (item.feature && features && features[item.feature] === false) return false;
    if (item.anyFeature && features && item.anyFeature.every((f) => features[f] === false)) return false;
    return true;
  };

  const isActive = (item) =>
    item.end ? location.pathname === item.to : location.pathname.startsWith(item.to);

  // Counts beside menu entries: the quotes sent back to me (the quote list's "Sent back to me" tab), asked only when Quotes is in the menu,
  // and again on every page visit so a quote sent again drops out.
  const askSentBack = NAV_SECTIONS.some((s) => [...(s.items || []), ...(s.groups || []).flatMap((g) => g.items)].some((i) => i.count === "quotesSentBack" && visible(i)));
  const [navCounts, setNavCounts] = useState({});
  useEffect(() => {
    if (!askSentBack) { setNavCounts({}); return undefined; }
    let live = true;
    // a count that cannot be had (no answer, no right) shows nothing
    // one request per page visit, shared with the quote list's tab (quotes/sentBack.ts)
    sentBackCounts(location.key).then((c) => live && setNavCounts({ quotesSentBack: menuCount(c) })).catch(() => {});
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [askSentBack, location.key, me?.id]);
  // each count says itself (menuCount: the Sales head sees what waits for changes, others what is sent back to them)
  const countOf = (item) => (item.count ? navCounts[item.count]?.n || 0 : 0);
  const countLabel = (label, items) => {
    const parts = items.filter((i) => countOf(i) > 0).map((i) => navCounts[i.count].words);
    return parts.length ? `${label}, ${parts.join(", ")}` : undefined;
  };
  const navLink = (item) => (
    <NavLink key={item.to} to={item.to} end={item.end} aria-label={countLabel(item.label, [item])}>
      {item.label}
      {countOf(item) > 0 ? <span className="nav-count" aria-hidden="true">{countOf(item)}</span> : null}
    </NavLink>
  );

  const [open, setOpen] = useState(() => new Set());
  const mainRef = useRef(null);

  const visibleGroups = (section) =>
    (section.groups || [])
      .map((group) => ({ ...group, items: group.items.filter(visible) }))
      .filter((group) => group.items.length);

  useEffect(() => {
    const next = new Set();
    NAV_SECTIONS.forEach((section) => {
      const leafActive = (section.items || []).filter(visible).some(isActive);
      const groupsActive = (section.groups || []).some((group) =>
        group.items.filter(visible).some(isActive)
      );
      if (leafActive || groupsActive) {
        next.add(section.key);
        (section.groups || []).forEach((group) => {
          if (group.items.filter(visible).some(isActive)) next.add(group.key);
        });
      }
    });
    if (next.size) setOpen(next); // only the section you are in stays open
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [location.pathname, canPlatform, canMetadata]);

  useEffect(() => {
    mainRef.current?.scrollTo({ top: 0 });
  }, [location.pathname]);

  const { theme, toggle: toggleTheme } = useTheme(view === "factory" ? "game" : undefined, view === "factory" ? "ff.theme" : "ff.theme.classic"); // the shell is drawn again (key) when the view changes
  // Every screen this user can open, for Ctrl+K, and the trail to the current one, shown above the page.
  const screens = NAV_SECTIONS.flatMap((section) => [
    ...(section.items || []).filter(visible).map((item) => ({ ...item, group: section.label, trail: [section.label] })),
    ...visibleGroups(section).flatMap((group) => group.items.map((item) => ({ ...item, group: group.label ? `${section.label} · ${group.label}` : section.label, trail: [section.label, group.label].filter(Boolean) }))),
  ]);
  const current = screens.filter(isActive).sort((a, b) => b.to.length - a.to.length)[0];

  const toggle = (key) =>
    setOpen((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });

  return (
    <div className="shell">
      <aside className="nav">
        <div className="brand" data-testid="brand">
          {brand?.logo_url ? <img src={brand.logo_url} alt="" style={{ height: 28, width: 28, objectFit: "contain", marginRight: 8, verticalAlign: "middle" }} /> : null}
          {brand?.name || "FutureForge"}
        </div>
        <CommandPalette items={screens} />
        {tenants?.length ? (
          <label className="field">
            <span>Tenant context</span>
            <select value={tenant?.id || ""} onChange={(e) => onSwitch(Number(e.target.value))}>
              {tenants.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
            </select>
          </label>
        ) : null}
        <div className="nav-scroll">
          {NAV_SECTIONS.map((section) => {
            const items = (section.items || []).filter(visible);
            const groups = visibleGroups(section);
            if (!items.length && !groups.length) return null;
            const expanded = open.has(section.key);
            return (
              <div className={`nav-section ${expanded ? "open" : ""}`} key={section.key}>
                <button type="button" className="nav-section-head" aria-expanded={expanded} onClick={() => toggle(section.key)} aria-label={countLabel(section.label, [...items, ...groups.flatMap((g) => g.items)])}>
                  {React.createElement(SECTION_ICONS[section.key] || Boxes, { className: "nav-icon", "aria-hidden": true })}
                  <span className="nav-label">{section.label}</span>
                  {[...items, ...groups.flatMap((g) => g.items)].reduce((t, i) => t + countOf(i), 0) > 0 ? <span className="nav-count" aria-hidden="true">{[...items, ...groups.flatMap((g) => g.items)].reduce((t, i) => t + countOf(i), 0)}</span> : null}
                  <ChevronRight className="nav-chevron" aria-hidden />
                </button>
                {expanded ? (
                  <div className="nav-section-body">
                    {section.scope ? <p className="nav-scope">{section.scope}</p> : null}
                    {items.map(navLink)}
                    {groups.map((group) => {
                      if (!group.label) {
                        return (
                          <div className="nav-group plain" key={group.key}>
                            {group.items.map(navLink)}
                          </div>
                        );
                      }
                      const groupExpanded = open.has(group.key);
                      return (
                        <div className={`nav-group ${groupExpanded ? "open" : ""}`} key={group.key}>
                          <button type="button" className="nav-group-head" aria-expanded={groupExpanded} onClick={() => toggle(group.key)}>
                            <span className="nav-label">{group.label}</span>
                            <ChevronRight className="nav-chevron" aria-hidden />
                          </button>
                          {groupExpanded ? (
                            <div className="nav-group-body">
                              {group.items.map(navLink)}
                            </div>
                          ) : null}
                        </div>
                      );
                    })}
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>
        <div className="nav-foot">
          <NotificationBell />
          <div className="nav-user">
            <span className="nav-avatar" aria-hidden>{(me.display_name || "?").trim().charAt(0).toUpperCase()}</span>
            <NavLink className="nav-name" to="/account" title="Your account: change your password">{me.display_name}</NavLink>
            <button className="nav-iconbtn" onClick={toggleTheme} aria-label={theme !== "light" ? "Light theme" : "Dark theme"} title={theme !== "light" ? "Light theme" : "Dark theme"}>
              {theme !== "light" ? <Sun aria-hidden size={16} /> : <Moon aria-hidden size={16} />}
            </button>
            <button className="nav-iconbtn" onClick={onLogout} aria-label="Sign out" title="Sign out"><LogOut aria-hidden size={16} /></button>
          </div>
          {onAllApps ? <button className="btn ghost" onClick={onAllApps}>All apps</button> : null}
          {onOtherView ? <button className="btn ghost" onClick={onOtherView}>{view === "factory" ? "Classic view" : "Factory view"}</button> : null}
        </div>
      </aside>
      <main className="main" ref={mainRef}>
        {current ? (
          <nav className="shell-crumbs" aria-label="You are here">
            {current.trail.map((part) => <span key={part}>{part}</span>)}
            <span aria-current="page">{current.label}</span>
          </nav>
        ) : null}
        {children}
      </main>
      <LiveAlerts />
    </div>
  );
}

/**
 * The menu entries this person may open (D22): the full menu's entries with the same checks the full menu made (platform and customer administrators,
 * the modules the customer uses, the sample company). The Control room and All apps list them by the one menu definition (navigation/places.ts).
 */
function menuEntries({ roles, features, sample, readable }) {
  const canPlatform = roles.some((r) => r.code === "platform.admin");
  const canMetadata = canPlatform || roles.some((r) => r.code === "iam.admin");
  const ok = (item) => mayOpen(item, readable) && !(item.platform && !canPlatform) && !(item.platformOrAdmin && !canMetadata) && !(item.sampleOnly && !sample)
    && !(item.feature && features && features[item.feature] === false) && !(item.anyFeature && features && item.anyFeature.every((f) => features[f] === false));
  const out = [];
  for (const section of NAV_SECTIONS) {
    for (const item of section.items || []) if (ok(item)) out.push({ to: item.to, label: item.label, section: section.label });
    for (const group of section.groups || []) for (const item of group.items || []) if (ok(item)) out.push({ to: item.to, label: item.label, section: group.label ? `${section.label}: ${group.label}` : section.label });
  }
  return out;
}

export default function App() {
  const [me, setMe] = useState(null);
  const [access, setAccess] = useState(null);
  const [tenant, setTenant] = useState(null);
  const [tenants, setTenants] = useState([]);
  const [deployment, setDeployment] = useState(null);
  const [ready, setReady] = useState(!getToken());
  const navigate = useNavigate();
  // The simple shell (D2): a person with a persona gets the short menu and a front page of cards; "All apps" opens the full menu.
  const [shell, setShell] = useState(null);
  // What the server says about the person's shell even without a persona: the customer's brand and whether this is the sample company.
  const [shellInfo, setShellInfo] = useState(null);
  // Whose shell answer we hold ("person:customer"). Until it is in, nothing is drawn: drawing a guessed shell first loaded a whole home page only to
  // throw it away when the answer came, and slowed the answer itself.
  const [shellFor, setShellFor] = useState(null);
  // Which menu resources this person may read and which AI permissions they hold (GET /api/workspace/readable): both views offer only the pages of
  // the person's roles.
  const [readable, setReadable] = useState(null);
  const saveViewMode = useCallback((mode) => personasApi.setViewMode?.(mode), []);
  // Each person chooses the factory view (the default) or the classic view, from a button in either shell (ui/viewMode.ts).
  const { mode: viewMode, setMode: setViewMode } = useViewMode(me?.id, { server: shellInfo?.view_mode, save: saveViewMode });
  const chooseView = (mode) => {
    setViewMode(mode);
    navigate("/");
  };

  function applyMe(res) {
    setMe(res.user);
    setAccess(res.access || null);
    setTenant(res.tenant || null);
    setTenants(res.tenants || []);
    setDeployment(res.deployment || null);
    setProcurementBase(res.deployment?.features?.procurement === true);
  }

  useEffect(() => {
    if (!getToken()) return;
    iam.me()
      .then(applyMe)
      .catch(() => setToken(null))
      .finally(() => setReady(true));
  }, []);

  // First sign-in of an administrator whose tenant has not finished setup lands
  // on the Getting started guide. Checked once per sign-in, and only when the
  // administrator arrives at the home page, so it never traps navigation.
  const onboardingChecked = useRef(false);
  const location = useLocation();
  useEffect(() => {
    if (!me) {
      onboardingChecked.current = false;
      return;
    }
    if (!access || !tenant || onboardingChecked.current) return;
    const isAdmin = (access.roles || []).some((r) => r.code === "platform.admin" || r.code === "iam.admin");
    if (!isAdmin) return;
    onboardingChecked.current = true;
    if (location.pathname !== "/") return;
    iam
      .onboarding()
      .then((o) => {
        if (!o.completed && !o.state?.dismissed_at) navigate("/onboarding", { replace: true });
      })
      .catch(() => {});
  }, [me, access, tenant]);

  useEffect(() => {
    if (!me || !tenant) {
      setShell(null);
      setShellInfo(null);
      setReadable(null);
      setShellFor(null); // signed out: the next sign-in, even as the same person, waits for its own answer
      return undefined;
    }
    let live = true;
    const key = `${me.id}:${tenant.id}`;
    // the menu's answer comes with the shell's, so the menu is drawn once, already for this person
    let menuCall;
    try {
      menuCall = Promise.resolve(iam.readable?.(MENU_RESOURCES, MENU_AI_PERMISSIONS)).then((r) => { if (live) setReadable(r || null); });
    } catch {
      menuCall = Promise.resolve();
    }
    menuCall = menuCall.catch(() => { if (live) setReadable(null); });
    try {
      const shellCall = Promise.resolve(personasApi.shell())
        .then((s) => { if (!live) return; setShell(s?.persona ? s : null); setShellInfo(s || null); })
        .catch(() => { if (live) { setShell(null); setShellInfo(null); } });
      Promise.all([shellCall, menuCall]).finally(() => { if (live) setShellFor(key); });
    } catch {
      setShell(null); // no personas interface (an older server): the full menu, as before
      menuCall.finally(() => { if (live) setShellFor(key); });
    }
    return () => {
      live = false;
    };
  }, [me?.id, tenant?.id]);

  // A persona whose home is not the workspace lands on its own home (homes.json home_path) after sign-in, once, and only from the front page; unless the
  // factory is the home (D16, the customer's home.factory setting, on by default), where everybody starts.
  const landed = useRef(false);
  useEffect(() => {
    if (!me) { landed.current = false; return; }
    if (!shell || landed.current || viewMode === "classic" || shell.factory_home) return; // D16: with the factory as home, everybody starts there
    landed.current = true;
    if (location.pathname === "/" && shell.home_key && shell.home_key !== "home" && shell.home_path && shell.home_path !== "/") navigate(shell.home_path, { replace: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [me, shell]);

  async function switchTenant(id) {
    if (!id || id === tenant?.id) return;
    try {
      await iam.selectTenant(id);
      const res = await iam.me();
      applyMe(res);
      navigate("/");
    } catch {
      /* ignore; the switcher keeps the previous tenant */
    }
  }

  function logout() {
    // Tell the server (the request takes the token now), but sign out here at once: a slow or unreachable server must not leave the button doing nothing.
    Promise.resolve(iam.logout?.()).catch(() => {});
    setToken(null);
    setMe(null);
    setAccess(null);
    setTenant(null);
    setTenants([]);
    setDeployment(null);
    navigate("/");
  }

  if (!ready) return <p className="mono" style={{ padding: 24 }}>Loading console…</p>;
  if (!me) {
    return (
      <LoginForm
        onLogin={(user) => {
          // Someone else than the person last signed in on this browser starts on the home page, never on the page the other person had open (it may not be
          // theirs). The first sign-in on a browser keeps the address it was opened with, so a shared link still opens.
          let last = null;
          try { last = window.localStorage.getItem("ff.lastUser"); window.localStorage.setItem("ff.lastUser", String(user?.id ?? "")); } catch { /* storage may be blocked */ }
          if (last != null && last !== String(user?.id ?? "") && location.pathname !== "/") navigate("/", { replace: true });
          // Wait for the full sign-in details (customer, roles) before drawing anything, so the shell is drawn once.
          iam.me().then(applyMe).catch(() => setMe(user));
        }}
      />
    );
  }
  if (tenant && shellFor !== `${me.id}:${tenant.id}`) return <p className="mono" style={{ padding: 24 }}>Loading console…</p>;

  // Each person chooses the factory view (the default: the 3D factory as home, in the game colours) or the classic view (the home cards). Both have the
  // same left menu, of the pages the person's roles may open. All apps is the searchable list of those pages.
  const frameShell = shell || shellInfo;
  const simple = Boolean(frameShell) && viewMode !== "classic";
  const isAdmin = (access?.roles || []).some((r) => r.code === "platform.admin" || r.code === "iam.admin");
  const entries = menuEntries({ roles: access?.roles || [], features: deployment?.features || null, sample: Boolean(frameShell?.sample), readable });
  // One shell and one left menu in both views, on every device: the role-based Shell. The factory view differs only by its 3D home and its colours.
  const frame = (children) => (
      <Shell me={me} access={access} tenant={tenant} tenants={tenants} deployment={deployment} brand={(shellInfo || shell)?.brand} sample={Boolean((shellInfo || shell)?.sample)} readable={readable} onSwitch={switchTenant} onLogout={logout} onAllApps={() => navigate("/apps")} key={simple ? "factory" : "classic"} view={simple ? "factory" : "classic"} onOtherView={frameShell ? () => chooseView(simple ? "classic" : "factory") : null}>
        {children}
      </Shell>
    );

  return frame(
    <>
      <ErrorBoundary>
      <React.Suspense fallback={<div className="page-loading mono">Loading…</div>}>
      <EntitlementGate deployment={deployment}>
      <Routes>
        <Route path="/" element={simple ? (
          // D16: a persona user's home is their factory, with the places, the quest log beside it, and their cards and missions under it
          <NewScreen><HomeWorld me={me} persona={frameShell.persona} brand={frameShell.brand} isAdmin={isAdmin}
            cards={<PersonaHome home={frameShell} userName={me.display_name || ""} features={deployment?.features} extra={<React.Suspense fallback={null}><DailyMissions /></React.Suspense>} />} /></NewScreen>
        ) : shell ? (
          // the classic view of a persona user: their home cards and missions, without the factory
          <PersonaHome home={shell} userName={me.display_name || ""} features={deployment?.features} extra={<React.Suspense fallback={null}><DailyMissions /></React.Suspense>} />
        ) : <DashboardPage me={me} />} />
        <Route path="/my-work" element={<MyWorkPage me={me} />} />
        <Route path="/quests" element={<NewScreen><QuestsPage me={me} /></NewScreen>} />
        <Route path="/events/:alertId" element={<NewScreen><EventPage /></NewScreen>} />
        <Route path="/orders" element={<NewScreen><OrdersPage /></NewScreen>} />
        <Route path="/me" element={<NewScreen><MePage /></NewScreen>} />
        <Route path="/control-room" element={<NewScreen><ControlRoom entries={entries} allowed={isAdmin} tenants={tenants} tenant={tenant} onSwitch={switchTenant} /></NewScreen>} />
        <Route path="/apps" element={<NewScreen><AllApps entries={entries} /></NewScreen>} />
        <Route path="/team" element={<NewScreen><TeamPage /></NewScreen>} />
        <Route path="/orders/:ref" element={<NewScreen><OrderRoadPage /></NewScreen>} />
        <Route path="/edition" element={<EditionPage access={access} />} />
        <Route path="/manufacturing" element={<ManufacturingWorkspacePage />} />
        <Route path="/quality" element={<QualityWorkspacePage />} />
        <Route
          path="/onboarding"
          element={<OnboardingPage me={me} access={access} tenant={tenant} deployment={deployment} />}
        />
        <Route path="/explorer" element={<ExplorerPage />} />
        <Route path="/organizations" element={<OrganizationsPage />} />
        <Route path="/organizations/:id" element={<OrganizationDetailPage />} />
        <Route path="/users" element={<UsersPage />} />
        <Route path="/users/:id" element={<UserDetailPage />} />
        <Route path="/groups" element={<GroupsPage />} />
        <Route path="/groups/:id" element={<GroupDetailPage />} />
        <Route path="/roles" element={<RolesPage />} />
        <Route path="/access" element={<AccessManagementPage />} />
        <Route path="/roles/:id" element={<RoleDetailPage />} />
        <Route path="/permissions" element={<PermissionsPage />} />
        <Route path="/authorization" element={<AuthorizationPage />} />
        <Route path="/security" element={<SecurityModelPage />} />
        <Route path="/data-governance" element={<DataGovernancePage />} />
        <Route path="/data-catalog" element={<DataCatalogPage />} />
        <Route path="/glossary" element={<GlossaryPage />} />
        <Route path="/data-lifecycle" element={<DataLifecyclePage />} />
        <Route path="/data-exchange" element={<DataExchangePage />} />
        <Route path="/migration" element={<MigrationPage />} />
        <Route path="/classification" element={<ClassificationPage />} />
        <Route path="/bom" element={<BomPage />} />
        <Route path="/pdm" element={<PdmPage />} />
        <Route path="/change" element={<ChangeManagementPage />} />
        <Route path="/requirements" element={<RequirementsPage />} />
        <Route path="/requirement-pdm" element={<RequirementPdmPage />} />
        <Route path="/requirement-manufacturing" element={<RequirementManufacturingPage />} />
        <Route path="/verification-validation" element={<VerificationValidationPage />} />
        <Route path="/manufacturing-quality" element={<ManufacturingQualityPage />} />
        <Route path="/shop-floor" element={<ShopFloorPage me={me} />} />
        <Route path="/production" element={<ProductionBoardPage />} />
        <Route path="/trace" element={<TracePage />} />
        <Route path="/stock" element={<StockPage />} />
        <Route path="/analytics" element={<AnalyticsPage />} />
        <Route path="/factory" element={<FactoryPage />} />
        <Route path="/factory/structure" element={<FactoryStructurePage />} />
        <Route path="/world" element={<Navigate to="/factory?mode=live" replace />} />
        <Route path="/plans" element={<PlansPage />} />
        <Route path="/mes-setup" element={<SetupPage />} />
        <Route path="/dispatch" element={<DispatchPage />} />
        <Route path="/service" element={<ServicePage />} />
        <Route path="/procurement" element={<ProcurementPage />} />
        <Route path="/procurement/requisitions" element={<ProcurementRequisitionsPage />} />
        <Route path="/procurement/orders" element={<ProcurementOrdersPage />} />
        <Route path="/procurement/receiving" element={<ProcurementReceivingPage />} />
        <Route path="/procurement/invoices" element={<ProcurementInvoicesPage />} />
        <Route path="/procurement/analytics" element={<ProcurementAnalyticsPage />} />
        <Route path="/procurement/portal" element={<ProcurementPortalPage />} />
        <Route path="/procurement/proposals" element={<ProcurementSourcesPage />} />
        <Route path="/procurement/contracts" element={<ProcurementContractsPage />} />
        <Route path="/procurement/vendors" element={<ProcurementVendorsPage />} />
        <Route path="/procurement/approval-setup" element={<ProcurementApprovalSetupPage />} />
        <Route path="/procurement/setup" element={<ProcurementSetupPage />} />
        <Route path="/procurement/settings" element={<ProcurementSettingsPage />} />
        <Route path="/planning/workbench" element={<AdvancedPlanningWorkbenchPage />} />
        <Route path="/planning/demand" element={<AdvancedPlanningDemandPage />} />
        <Route path="/projects" element={<ProjectList />} />
        <Route path="/projects/:ref" element={<ProjectPage />} />
        <Route path="/quotes" element={<QuoteList />} />
        <Route path="/quotes/:ref" element={<QuoteBuilder />} />
        <Route path="/planning/forecast" element={<AdvancedPlanningForecastPage />} />
        <Route path="/planning/previews" element={<PlanPreviews />} />
        <Route path="/simulation" element={<Navigate to="/factory?mode=simulate" replace />} />
        <Route path="/control-tower" element={<ControlTower features={deployment?.features} />} />
        <Route path="/control-tower/engineering" element={<EngineeringView />} />
        <Route path="/sample-panel" element={<SamplePanel />} />
        <Route path="/planning/alerts" element={<AlertCentre />} />
        <Route path="/procurement/buying-list" element={<BuyingList />} />
        <Route path="/procurement/dock" element={<Dock />} />
        <Route path="/planning/inputs" element={<PlanInputs />} />
        <Route path="/planning/orders" element={<AdvancedPlanningOrdersPage />} />
        <Route path="/planning/settings" element={<AdvancedPlanningSettingsPage />} />
        <Route path="/operators" element={<OperatorsPage />} />
        <Route path="/assign-jobs" element={<AssignJobsPage />} />
        <Route path="/schedule" element={<SchedulePage />} />
        <Route path="/predictive-intelligence" element={<PredictiveIntelligencePage />} />
        <Route path="/digital-thread" element={<DigitalThreadPage />} />
        <Route path="/traceability" element={<TraceabilityPage />} />
        <Route path="/standards-exchange" element={<StandardsExchangePage />} />
        <Route path="/reporting" element={<ReportingAnalyticsPage />} />
        <Route path="/observability" element={<DataObservabilityPage />} />
        <Route path="/policy" element={<PolicyPage />} />
        <Route path="/authentication" element={<AuthenticationPage />} />
        <Route path="/sessions" element={<SessionsPage />} />
        <Route path="/mfa" element={<MfaPage />} />
        <Route path="/account" element={<AccountPage />} />
        <Route path="/tenants" element={<TenantsPage />} />
        <Route path="/configuration" element={<ConfigurationPage />} />
        <Route path="/metadata" element={<MetadataPage />} />
        <Route path="/properties" element={<PropertiesAdminPage canGlobal={(access?.roles || []).some((r) => r.code === "platform.admin")} />} />
        <Route path="/objects" element={<ObjectsPage />} />
        <Route path="/objects/:id" element={<ObjectDetailPage />} />
        <Route path="/relationship-types" element={<RelationshipTypesPage />} />
        <Route path="/lifecycles" element={<LifecyclePage />} />
        <Route path="/workflows" element={<WorkflowPage mode="user" me={me} />} />
        <Route path="/workflows/templates" element={<WorkflowPage mode="config" />} />
        <Route path="/platform" element={<PlatformPage />} />
        <Route path="/deployment" element={<DeploymentPage />} />
        <Route path="/personas" element={<PersonasPage />} />
        <Route path="/registry" element={<RegistryAdminPage />} />
        <Route path="/audit" element={<AuditPage />} />
        <Route path="/notifications" element={<NotificationsPage />} />
        <Route path="/notifications/admin" element={<NotificationAdminPage />} />
        <Route path="/delivery/admin" element={<DeliveryAdminPage />} />
        <Route path="/files" element={<FilesPage />} />
        <Route path="/files/admin" element={<FileAdminPage />} />
        <Route path="/files/:ref" element={<FileDetailPage />} />
        <Route path="/content" element={<ContentPage />} />
        <Route path="/content/admin" element={<ContentAdminPage />} />
        <Route path="/search" element={<SearchPage />} />
        <Route path="/search/foundation" element={<SearchFoundationPage />} />
        <Route path="/search/admin" element={<SearchAdminPage />} />
        <Route path="/integration" element={<IntegrationPage />} />
        <Route path="/events" element={<EventsPage />} />
        <Route path="/numbering" element={<NumberingPage />} />
        <Route path="/versioning" element={<VersioningPage />} />
        <Route path="/reference-data" element={<ReferenceDataPage />} />
        <Route path="/ai" element={<AiDashboardPage />} />
        <Route path="/ai/chat" element={<AiChatPage />} />
        <Route path="/ai/search" element={<AiSearchPage />} />
        <Route path="/ai/knowledge" element={<AiKnowledgePage />} />
        <Route path="/ai/jobs" element={<AiJobsPage />} />
        <Route path="/ai/agents" element={<AiAgentsPage />} />
        <Route path="/ai/agents/admin" element={<AiAgentAdminPage />} />
        <Route path="/ai/graph" element={<AiKnowledgeGraphPage />} />
        <Route path="/ai/product" element={<AiProductBomPage />} />
        <Route
          path="/ai/manufacturing-quality"
          element={<AiManufacturingQualityPage />}
        />
        <Route
          path="/ai/predictive"
          element={<AiPredictiveIntelligencePage />}
        />
        <Route path="/ai/models" element={<AiModelsPage />} />
        <Route path="/ai/experiments" element={<AiExperimentsPage />} />
        <Route path="/ai/evaluations" element={<AiEvaluationsPage />} />
        <Route path="/ai/usage" element={<AiUsagePage />} />
        <Route path="/ai/events" element={<AiEventsPage />} />
        <Route path="/ai/audit" element={<AiAuditPage />} />
        <Route path="/jobs" element={<JobsDashboardPage />} />
        <Route path="/jobs/list" element={<JobsPage />} />
        <Route path="/jobs/execution" element={<JobExecutionPage />} />
        <Route path="/jobs/workers" element={<JobWorkersPage />} />
        <Route path="/jobs/dead-letter" element={<JobDeadLetterPage />} />
        <Route path="/jobs/queues" element={<JobQueuesPage />} />
        <Route path="/jobs/schedules" element={<JobSchedulesPage />} />
        <Route path="/jobs/admin" element={<JobTypesPage />} />
        <Route path="/jobs/:id" element={<JobDetailPage />} />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
      </EntitlementGate>
      </React.Suspense>
      </ErrorBoundary>
    </>
  );
}
