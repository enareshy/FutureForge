// Event codes the AI platform consumes in Phase 1 (PDM, BOM, change, quality). Requirements and
// verification & validation are a later phase. BOM baselines, transformations, validations,
// comparisons and roll-ups are deliberately not forwarded: the AI model has no baselines and
// computes the others itself (see NOT_APPLICABLE in ai_api/domain/sync_projection.py).
export const AI_SYNC_EVENT_TYPES = Object.freeze([
  "PdmItemCreated", "PdmItemUpdated", "PdmItemDeleted", "PdmItemStatusChanged",
  "PdmRevisionCreated", "PdmRevisionRevised", "PdmRevisionReleased", "PdmRevisionStatusChanged",
  "BomCreated", "BomUpdated", "BomRevisionCreated", "BomRevisionRevised", "BomRevisionReleased",
  "BomRevisionStatusChanged", "BomLineAdded", "BomLineUpdated", "BomLineRemoved",
  "BomSubstituteAdded", "BomSubstituteRemoved",
  "ChangeRequestCreated", "ChangeRequestSubmitted", "ChangeRequestScreened", "ChangeRequestPromoted",
  "ChangeOrderCreated", "ChangeOrderSubmitted", "ChangeOrderApproved", "ChangeOrderRejected",
  "ChangeOrderReturned", "ChangeOrderReleased", "ChangeOrderCancelled",
  "ChangeAffectedItemAdded", "ChangeAffectedItemRemoved",
  "QualityIssueCreated", "QualityIssueStatusChanged", "QualityInspectionRecorded",
  "QualityInspectionStatusChanged", "CorrectiveActionChanged",
]);
