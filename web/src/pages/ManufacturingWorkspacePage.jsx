import React from "react";
import { Link } from "react-router-dom";
import { iam, manufacturingQuality as mq, requirementManufacturing as rm } from "../api.js";
import { useSection } from "../workspace/useSection.js";
import { Panel, SectionBody, Stat, WorkspaceGate, WorkspaceSwitcher } from "../mfq/WorkspaceParts.jsx";
import { canManufacturing, canQuality, manufacturingIssues, objectPath, titleCase } from "../mfq/model.js";

// Manufacturing workspace.
//
// What the platform actually knows about manufacturing is how requirements are carried into the
// manufacturing definition (EBOM -> MBOM -> process/operations -> characteristics and CTQs), so this
// workspace reports exactly that, from the requirement-manufacturing API. It does not show production
// output, work-order status, OEE, throughput or downtime: no such data exists in the platform.
//
// Quality issues appear here only when they name a manufacturing operation (the one real join between
// the two modules), and are read from the quality API with that module's own permission.
const RM = "/requirement-manufacturing";

export default function ManufacturingWorkspacePage() {
  const ctx = useSection(() => iam.workspace(), true);
  const caps = ctx.data?.capabilities || {};
  const ready = ctx.status === "ready";
  const allowed = canManufacturing(caps);

  const coverage = useSection(() => rm.coverage(), ready && allowed);
  // Gaps have their own permission in the module; a refusal only affects this section.
  const gaps = useSection(() => rm.gaps("?page_size=1"), ready && allowed);
  const issues = useSection(() => mq.issues("?pageSize=100"), ready && allowed && Boolean(caps.mfq_issues));

  const req = coverage.data?.requirements;
  const ctq = coverage.data?.ctq;
  const gapSummary = gaps.data?.summary;
  const opIssues = manufacturingIssues(issues.data?.items);

  return (
    <>
      <div className="topbar">
        <div>
          <div className="brand">Workspace</div>
          <h1>Manufacturing</h1>
          <p className="sub">How requirements are carried into manufacturing definitions, what is missing, and related quality issues.</p>
        </div>
        <WorkspaceSwitcher caps={caps} current="manufacturing" />
      </div>

      <WorkspaceGate caps={ctx} allowed={allowed} what="Manufacturing">
        <Panel title="Requirement coverage" id="m-coverage" to={`${RM}?tab=matrix`} linkLabel="Matrix & gaps">
          <SectionBody section={coverage} noun="coverage figures" hasData={Boolean(req)} emptyTitle="No requirements to cover yet" emptyMessage="Coverage appears once requirements exist and are allocated to manufacturing definitions.">
            {req && req.requirements === 0 ? (
              <p className="muted">There are no requirements to measure yet.</p>
            ) : (
              <>
                <dl className="ws-stats">
                  <Stat label="requirements" value={req?.requirements} />
                  <Stat label="covered" value={req?.COVERED} />
                  <Stat label="partially covered" value={req?.PARTIAL} />
                  <Stat label="with gaps" value={req?.GAP} to={`${RM}?tab=matrix`} />
                  <Stat label="not allocated" value={req?.UNALLOCATED} to={`${RM}?tab=allocations`} />
                </dl>
                {req?.coverage_pct != null ? (
                  <p className="muted">
                    Coverage score {req.coverage_pct}% (covered count fully, partially covered count half). This describes how far requirements are allocated
                    to manufacturing definitions; it says nothing about production results.
                  </p>
                ) : null}
              </>
            )}
            {ctq && ctq.total > 0 ? (
              <p>
                Critical-to-quality characteristics: {ctq.total}.{" "}
                <Link to={`${RM}?tab=characteristics`}>
                  {ctq.without_operation} without a manufacturing operation, {ctq.without_requirement} without a requirement
                </Link>
                .
              </p>
            ) : null}
          </SectionBody>
        </Panel>

        <Panel title="Gaps to close" id="m-gaps" to={`${RM}?tab=matrix`} linkLabel="Review gaps">
          <SectionBody section={gaps} noun="gaps" hasData={Boolean(gapSummary)}>
            {gapSummary && gapSummary.total === 0 ? (
              <p>No gaps were found by the enabled checks.</p>
            ) : gapSummary ? (
              <>
                <p><b>{gapSummary.total}</b> gap{gapSummary.total === 1 ? "" : "s"} found.</p>
                <ul className="mfq-list">
                  {Object.entries(gapSummary.by_rule || {}).map(([rule, n]) => (
                    <li key={rule}>{titleCase(rule)}: {n}</li>
                  ))}
                </ul>
              </>
            ) : null}
          </SectionBody>
        </Panel>

        {caps.mfq_issues ? (
          <Panel title="Quality issues on manufacturing operations" id="m-issues" to="/manufacturing-quality?tab=issues" linkLabel="All quality issues">
            <SectionBody section={issues} noun="quality issues" hasData={opIssues.length > 0} emptyTitle="No active issues tied to an operation" emptyMessage="Active quality issues that name a manufacturing operation will be listed here.">
              <ul className="mfq-list">
                {opIssues.slice(0, 8).map((i) => (
                  <li key={i.id}>
                    <b>{i.code}</b> {i.title} <span className="badge">{titleCase(i.severity)}</span>{" "}
                    <span className="muted">
                      Operation <Link to={objectPath(i.operation_object_id)}>#{i.operation_object_id}</Link>
                      {objectPath(i.product_object_id) ? <> · Product <Link to={objectPath(i.product_object_id)}>#{i.product_object_id}</Link></> : null}
                    </span>
                  </li>
                ))}
              </ul>
            </SectionBody>
          </Panel>
        ) : null}

        <Panel title="Go to" id="m-nav">
          <ul className="mfq-links">
            <li><Link to={`${RM}?tab=bop`}>Process and operations (BOP)</Link></li>
            <li><Link to={`${RM}?tab=ebomMbom`}>EBOM to MBOM</Link></li>
            <li><Link to={`${RM}?tab=characteristics`}>Characteristics and CTQ</Link></li>
            <li><Link to={`${RM}?tab=impact`}>Change impact</Link></li>
            <li><Link to="/my-work">My work</Link></li>
            {canQuality(caps) ? <li><Link to="/quality">Quality workspace</Link></li> : null}
          </ul>
        </Panel>
      </WorkspaceGate>
    </>
  );
}
