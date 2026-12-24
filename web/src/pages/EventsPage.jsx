import React, { useState } from "react";
import {
  EventsOverviewPanel,
  EventRecordsPanel,
  EventHandlersPanel,
  EventTracePanel,
  EventRegistryPanel,
  EventSubscriptionsPanel,
  EventDeliveriesPanel,
  EventDeadLetterPanel,
  EventReplayPanel,
  EventRetentionPanel,
  EventTopologyPanel,
} from "../components/events/EventsPanels.jsx";
import ViewTabs from "../components/ViewTabs.jsx";

const TABS = [
  ["overview", "Overview"],
  ["records", "Event records"],
  ["handlers", "Handlers"],
  ["trace", "Trace"],
  ["registry", "Event registry"],
  ["subscriptions", "Subscriptions"],
  ["deliveries", "Deliveries"],
  ["deadletters", "Dead letters"],
  ["replay", "Replay"],
  ["retention", "Retention"],
  ["topology", "Topics & queues"],
];

export default function EventsPage() {
  const [tab, setTab] = useState("overview");

  return (
    <>
      <div className="topbar">
        <div>
          <div className="brand">Platform</div>
          <h1>Event & messaging framework</h1>
          <div className="sub">
            Publish, route and consume platform events with schema governance, delivery guarantees, replay and end-to-end traceability.
          </div>
        </div>
      </div>

      <ViewTabs tabs={TABS} value={tab} onChange={(next) => setTab(next)} />

      {tab === "overview" ? <EventsOverviewPanel /> : null}
      {tab === "records" ? <EventRecordsPanel /> : null}
      {tab === "handlers" ? <EventHandlersPanel /> : null}
      {tab === "trace" ? <EventTracePanel /> : null}
      {tab === "registry" ? <EventRegistryPanel /> : null}
      {tab === "subscriptions" ? <EventSubscriptionsPanel /> : null}
      {tab === "deliveries" ? <EventDeliveriesPanel /> : null}
      {tab === "deadletters" ? <EventDeadLetterPanel /> : null}
      {tab === "replay" ? <EventReplayPanel /> : null}
      {tab === "retention" ? <EventRetentionPanel /> : null}
      {tab === "topology" ? <EventTopologyPanel /> : null}
    </>
  );
}
