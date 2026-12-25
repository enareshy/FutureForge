// /quests (D15): the quest log as a full page. D16 puts the same log beside the factory on the home screen.
import * as React from "react";
import { useSearchParams } from "react-router-dom";
import { Page } from "../ui/index.ts";
import { QuestLog } from "./QuestLog.tsx";

export function QuestsPage({ me }: { me?: any }) {
  const [params] = useSearchParams();
  return (
    <Page title="Quests">
      <p className="-mt-2 mb-4 text-muted">Everything waiting for you, from every department, in one list.</p>
      <QuestLog me={me} initialKey={params.get("open")} place={params.get("place")} />
    </Page>
  );
}
export default QuestsPage;
