import { useCallback, useEffect, useState } from "react";
import { change } from "../api.js";

// The steps each record can take, from the customer's own workflow. A record follows the workflow version it started on, so the hook
// loads the published one plus any older version still in use. `stepsFor(row)` is the list of steps from the row's current status.
// Roles and permissions are enforced by the server when a step is taken; a refusal is shown to the user.
export default function useWorkflowSteps(recordKind) {
  const [state, setState] = useState({ published_id: null, workflows: [] });
  const reload = useCallback(async () => {
    try {
      setState(await change.workflowsInUse(recordKind));
    } catch {
      setState({ published_id: null, workflows: [] });
    }
  }, [recordKind]);
  useEffect(() => {
    reload();
  }, [reload]);

  const workflowOf = (row) => state.workflows.find((w) => w.id === (row.workflow_id ?? state.published_id)) || state.workflows.find((w) => w.id === state.published_id) || null;
  const stepsFor = (row) => workflowOf(row)?.steps.filter((t) => t.from_status === row.status) || [];
  const kindOfStatus = (row, code) => workflowOf(row)?.statuses.find((s) => s.code === code)?.kind ?? null;
  const statusesFor = (row) => workflowOf(row)?.statuses || [];
  return { stepsFor, kindOfStatus, statusesFor, reload, ready: state.workflows.length > 0 };
}

/** Colour for a status by its kind, so it does not depend on the names a customer chose. */
export function toneForKind(kind) {
  if (["approved", "released", "done"].includes(kind)) return "ok";
  if (["start", "working", "decision"].includes(kind)) return "warn";
  if (kind === "closed-negative") return "danger";
  return undefined;
}
