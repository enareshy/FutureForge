import React, { useEffect, useState } from "react";
import { iam } from "../api.js";
import ConfirmDialog, { describeImpact } from "./ConfirmDialog.jsx";
import { useFeedback } from "../feedback/FeedbackProvider.jsx";
import { formatError } from "../errors.js";

// Confirmation for deleting an organization, group or role. The impact comes from
// the server (`/api/deletion-impact`), the same code that blocks and audits the
// delete, so what the dialog shows is what the delete will do. `run` performs the
// actual delete; the server still enforces permission, tenant scope and blockers.
export default function DeleteConfirm({ kind, id, title, typedConfirm, run, onDone, onCancel }) {
  const [state, setState] = useState({ loading: true, error: "", impact: null });
  const feedback = useFeedback();

  useEffect(() => {
    let live = true;
    iam
      .deletionImpact(kind, id)
      .then((impact) => live && setState({ loading: false, error: "", impact }))
      .catch((e) => live && setState({ loading: false, error: formatError(e), impact: null }));
    return () => {
      live = false;
    };
  }, [kind, id]);

  const { impact } = state;
  return (
    <ConfirmDialog
      title={title}
      target={impact ? { ...impact.target, type: impact.target.type } : null}
      severity="permanent"
      reversible={false}
      typedConfirm={typedConfirm && impact ? typedConfirm(impact) : ""}
      impact={{
        loading: state.loading,
        error: state.error,
        lines: describeImpact(impact),
        blocked: Boolean(impact && !impact.can_delete),
        blockers: impact?.blockers || [],
      }}
      confirmLabel="Delete permanently"
      busyLabel="Deleting…"
      onConfirm={async () => {
        await run();
        feedback.success(`${impact?.target?.name || impact?.target?.code || "The item"} was deleted permanently.`, {
          title: "Deleted",
        });
        onDone();
      }}
      onCancel={onCancel}
    />
  );
}
