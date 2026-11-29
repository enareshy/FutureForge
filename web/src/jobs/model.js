// Customer wording for background jobs, built only from what the jobs API returns.
//
// Statuses are the ones the jobs service defines (created, queued, waiting_for_dependency, scheduled,
// running, paused, completed, failed, retrying, cancel_requested, cancelled, timed_out, skipped).
// Duration is computed only from recorded timestamps; progress is shown only when the service
// reported some; the failure message is shown only if it looks written for people (see errors.js),
// never the internal error code, a stack frame or a payload.
import { safeServerMessage } from "../errors.js";

const INFO = {
  created: { title: "Created", text: "The job was created and has not been queued yet." },
  queued: { title: "Queued", text: "Waiting for a worker to pick it up." },
  waiting_for_dependency: { title: "Waiting for another job", text: "It will start once the jobs it depends on have finished." },
  scheduled: { title: "Scheduled", text: "It is set to run at a later time." },
  running: { title: "Running", text: "A worker is processing it now." },
  paused: { title: "Paused", text: "It was paused and will not run until it is resumed." },
  completed: { title: "Completed", text: "It finished successfully." },
  failed: { title: "Failed", text: "It stopped with an error." },
  retrying: { title: "Retry pending", text: "It failed and is being tried again." },
  cancel_requested: { title: "Cancelling", text: "A cancellation was requested; it will stop shortly." },
  cancelled: { title: "Cancelled", text: "It was cancelled and did not finish." },
  timed_out: { title: "Timed out", text: "It ran for longer than allowed and was stopped." },
  skipped: { title: "Skipped", text: "It was skipped and did not run." },
};

export const RETRYABLE = ["failed", "timed_out", "cancelled", "skipped"];
export const PAUSABLE = ["queued", "running", "retrying", "scheduled"];
export const CANCELLABLE = ["created", "queued", "waiting_for_dependency", "scheduled", "running", "paused", "retrying"];
const IN_FLIGHT = ["running", "retrying", "paused", "cancel_requested"];

export function jobStatusInfo(status) {
  return INFO[status] || { title: String(status || "Unknown").replace(/_/g, " "), text: "The service didn't describe this status." };
}

/** Seconds between the recorded start and completion, or null when either timestamp is missing/invalid. */
export function jobDurationSeconds(job) {
  if (!job?.started_at || !job?.completed_at) return null;
  const start = Date.parse(String(job.started_at).replace(" ", "T") + (/[zZ]|[+-]\d\d:?\d\d$/.test(job.started_at) ? "" : "Z"));
  const end = Date.parse(String(job.completed_at).replace(" ", "T") + (/[zZ]|[+-]\d\d:?\d\d$/.test(job.completed_at) ? "" : "Z"));
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return null;
  return (end - start) / 1000;
}

/**
 * A progress bar means something only while a job is in flight and has reported progress or a stage.
 * A queued job's 0 is "not started", not "0% done"; a finished job's state is its status.
 */
export function showsProgress(job) {
  if (!job || !IN_FLIGHT.includes(job.status)) return false;
  return Number(job.progress) > 0 || Boolean(job.stage);
}

/** Which of Pause / Resume / Retry / Cancel apply, and a plain reason when none does. */
export function jobActions(job) {
  const s = job?.status;
  const actions = [];
  if (PAUSABLE.includes(s)) actions.push("pause");
  if (s === "paused") actions.push("resume");
  if (RETRYABLE.includes(s)) actions.push("retry");
  if (CANCELLABLE.includes(s)) actions.push("cancel");
  let reason = "";
  if (!actions.length) {
    reason =
      s === "completed"
        ? "This job finished, so there is nothing to pause, cancel or retry."
        : s === "cancel_requested"
          ? "A cancellation is already in progress."
          : "No actions apply to a job in this state.";
  }
  return { actions, reason };
}

/** Safe guidance for a job that did not finish. Never quotes the error code or a payload. */
export function failureGuidance(job) {
  const s = job?.status;
  if (!["failed", "timed_out", "cancelled", "skipped"].includes(s)) return null;
  const message = safeServerMessage(job.error_message);
  const retries = Number(job.retry_count) || 0;
  const max = Number(job.max_retries);
  const steps = [];
  if (s === "cancelled") steps.push("It was stopped on purpose. Use Retry if it should run again.");
  else if (s === "skipped") steps.push("It was skipped. Use Retry to run it.");
  else if (s === "timed_out") steps.push("Use Retry to run it again. If it keeps timing out, ask an administrator to review its time limit.");
  else steps.push("Use Retry to run it again once the cause is resolved.");
  if (Number.isFinite(max) && max > 0 && retries >= max) steps.push(`It has already been retried ${retries} of ${max} times, so automatic retries are used up.`);
  steps.push("If it fails again, contact your administrator and quote the job reference.");
  return { message, steps };
}
