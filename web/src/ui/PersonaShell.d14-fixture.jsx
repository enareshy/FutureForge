// Test fixture (D14): the persona shell on a phone with the live alerts, the way App.jsx's PersonaFrame puts them together.
import React from "react";
import shellData from "../../../server/services/personas/shell.json";
import { PersonaShell } from "./PersonaShell.tsx";
import { LiveAlerts } from "../live/LiveAlerts.tsx";

const shell = { persona: { code: "receiving", name: "Receiving clerk" }, home_key: "receiving", menu: shellData.profiles.receiving.menu, brand: { name: "Acme Works", logo_url: "", accent_color: "" } };

export function LiveAlertsOnPhone() {
  return (
    <PersonaShell shell={shell} userName="Rita Receiver" canOpenAllApps={false} onAllApps={() => {}} onLogout={() => {}} layout="phone" alertCount={4}>
      <p>Front page</p>
      <LiveAlerts badge={false} />
    </PersonaShell>
  );
}
