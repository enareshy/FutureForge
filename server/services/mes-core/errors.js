// Stable error codes for MES core. The HTTP layer serializes `code` next to the message so clients branch on identifiers.
import { HttpError } from "../../validation.js";

export const MES_CORE_ERROR_CODES = Object.freeze({
  NODE_NOT_FOUND: "MES_NODE_NOT_FOUND",
  NODE_CONFLICT: "MES_NODE_CONFLICT",
  INVALID_NODE: "MES_INVALID_NODE",
  NODE_IN_USE: "MES_NODE_IN_USE",
  RESOURCE_NOT_FOUND: "MES_RESOURCE_NOT_FOUND",
  RESOURCE_CONFLICT: "MES_RESOURCE_CONFLICT",
  INVALID_RESOURCE: "MES_INVALID_RESOURCE",
  RESOURCE_IN_USE: "MES_RESOURCE_IN_USE",
  PLAN_NOT_FOUND: "MES_PLAN_NOT_FOUND",
  PLAN_CONFLICT: "MES_PLAN_CONFLICT",
  INVALID_PLAN: "MES_INVALID_PLAN",
  PLAN_NOT_EDITABLE: "MES_PLAN_NOT_EDITABLE",
  PLAN_NOT_RELEASABLE: "MES_PLAN_NOT_RELEASABLE",
  OPERATION_NOT_FOUND: "MES_OPERATION_NOT_FOUND",
  OPERATION_CONFLICT: "MES_OPERATION_CONFLICT",
  INVALID_OPERATION: "MES_INVALID_OPERATION",
  WORK_ORDER_NOT_FOUND: "MES_WORK_ORDER_NOT_FOUND",
  WORK_ORDER_CONFLICT: "MES_WORK_ORDER_CONFLICT",
  INVALID_WORK_ORDER: "MES_INVALID_WORK_ORDER",
  WORK_ORDER_STATE: "MES_WORK_ORDER_STATE",
  INVALID_CALENDAR: "MES_INVALID_CALENDAR",
  CALENDAR_CONFLICT: "MES_CALENDAR_CONFLICT",
  BOOKING_NOT_FOUND: "MES_BOOKING_NOT_FOUND",
  BOOKING_CONFLICT: "MES_BOOKING_CONFLICT",
  INVALID_BOOKING: "MES_INVALID_BOOKING",
  SCHEDULE_CONFLICT: "MES_SCHEDULE_CONFLICT",
  INVALID_SCHEDULE: "MES_INVALID_SCHEDULE",
  EXECUTION_NOT_FOUND: "MES_EXECUTION_NOT_FOUND",
  EXECUTION_NOT_READY: "MES_EXECUTION_NOT_READY",
  EXECUTION_STATE: "MES_EXECUTION_STATE",
  INVALID_EXECUTION: "MES_INVALID_EXECUTION",
  TRACKING_CONFLICT: "MES_TRACKING_CONFLICT",
  INVALID_TRACKING: "MES_INVALID_TRACKING",
  IDENTITY_NOT_FOUND: "MES_IDENTITY_NOT_FOUND",
  IDENTITY_CONFLICT: "MES_IDENTITY_CONFLICT",
  INVALID_IDENTITY: "MES_INVALID_IDENTITY",
  INVENTORY_NOT_FOUND: "MES_INVENTORY_NOT_FOUND",
  INVENTORY_CONFLICT: "MES_INVENTORY_CONFLICT",
  INVALID_INVENTORY: "MES_INVALID_INVENTORY",
  SERVICE_NOT_FOUND: "MES_SERVICE_NOT_FOUND",
  SERVICE_CONFLICT: "MES_SERVICE_CONFLICT",
  INVALID_SERVICE: "MES_INVALID_SERVICE",
  PROCUREMENT_NOT_FOUND: "MES_PROCUREMENT_NOT_FOUND",
  PROCUREMENT_CONFLICT: "MES_PROCUREMENT_CONFLICT",
  INVALID_PROCUREMENT: "MES_INVALID_PROCUREMENT",
  DISPATCH_NOT_FOUND: "MES_DISPATCH_NOT_FOUND",
  DISPATCH_CONFLICT: "MES_DISPATCH_CONFLICT",
  INVALID_DISPATCH: "MES_INVALID_DISPATCH",
  QUALITY_NOT_FOUND: "MES_QUALITY_NOT_FOUND",
  QUALITY_CONFLICT: "MES_QUALITY_CONFLICT",
  INVALID_QUALITY: "MES_INVALID_QUALITY",
  INVALID_INTAKE: "MES_INVALID_INTAKE",
});

function failure(status, message, code, details) {
  const error = new HttpError(status, message, details);
  error.code = code;
  return error;
}

export const nodeNotFound = (ref) => failure(404, "Factory node not found", MES_CORE_ERROR_CODES.NODE_NOT_FOUND, { ref: String(ref) });
export const nodeConflict = (code) => failure(409, `A factory node with code ${code} already exists`, MES_CORE_ERROR_CODES.NODE_CONFLICT, { code });
export const invalidNode = (message, details) => failure(422, message, MES_CORE_ERROR_CODES.INVALID_NODE, details);
export const nodeInUse = (message, details) => failure(409, message, MES_CORE_ERROR_CODES.NODE_IN_USE, details);
export const resourceNotFound = (ref) => failure(404, "Resource not found", MES_CORE_ERROR_CODES.RESOURCE_NOT_FOUND, { ref: String(ref) });
export const resourceConflict = (code) => failure(409, `A resource with code ${code} already exists`, MES_CORE_ERROR_CODES.RESOURCE_CONFLICT, { code });
export const invalidResource = (message, details) => failure(422, message, MES_CORE_ERROR_CODES.INVALID_RESOURCE, details);

export const resourceInUse = (message, details) => failure(409, message, MES_CORE_ERROR_CODES.RESOURCE_IN_USE, details);
export const planNotFound = (ref) => failure(404, "Process plan not found", MES_CORE_ERROR_CODES.PLAN_NOT_FOUND, { ref: String(ref) });
export const planConflict = (message, details) => failure(409, message, MES_CORE_ERROR_CODES.PLAN_CONFLICT, details);
export const invalidPlan = (message, details) => failure(422, message, MES_CORE_ERROR_CODES.INVALID_PLAN, details);
export const planNotEditable = (status) => failure(409, `A ${String(status).toLowerCase()} process plan cannot be changed; make a new revision`, MES_CORE_ERROR_CODES.PLAN_NOT_EDITABLE, { status });
export const planNotReleasable = (message, details) => failure(422, message, MES_CORE_ERROR_CODES.PLAN_NOT_RELEASABLE, details);
export const operationNotFound = (ref) => failure(404, "Operation not found", MES_CORE_ERROR_CODES.OPERATION_NOT_FOUND, { ref: String(ref) });
export const operationConflict = (message, details) => failure(409, message, MES_CORE_ERROR_CODES.OPERATION_CONFLICT, details);
export const invalidOperation = (message, details) => failure(422, message, MES_CORE_ERROR_CODES.INVALID_OPERATION, details);

export const workOrderNotFound = (ref) => failure(404, "Work order not found", MES_CORE_ERROR_CODES.WORK_ORDER_NOT_FOUND, { ref: String(ref) });
export const workOrderConflict = (message, details) => failure(409, message, MES_CORE_ERROR_CODES.WORK_ORDER_CONFLICT, details);
export const invalidWorkOrder = (message, details) => failure(422, message, MES_CORE_ERROR_CODES.INVALID_WORK_ORDER, details);
export const workOrderState = (message, details) => failure(409, message, MES_CORE_ERROR_CODES.WORK_ORDER_STATE, details);

export const invalidCalendar = (message, details) => failure(422, message, MES_CORE_ERROR_CODES.INVALID_CALENDAR, details);
export const calendarConflict = (message, details) => failure(409, message, MES_CORE_ERROR_CODES.CALENDAR_CONFLICT, details);
export const bookingNotFound = (ref) => failure(404, "Booking not found", MES_CORE_ERROR_CODES.BOOKING_NOT_FOUND, { ref: String(ref) });
export const bookingConflict = (message, conflicts) => failure(409, message, MES_CORE_ERROR_CODES.BOOKING_CONFLICT, { conflicts });
export const invalidBooking = (message, details) => failure(422, message, MES_CORE_ERROR_CODES.INVALID_BOOKING, details);
export const scheduleConflict = (message, details) => failure(409, message, MES_CORE_ERROR_CODES.SCHEDULE_CONFLICT, details);
export const invalidSchedule = (message, details) => failure(422, message, MES_CORE_ERROR_CODES.INVALID_SCHEDULE, details);

export const executionNotFound = (ref) => failure(404, "Execution not found", MES_CORE_ERROR_CODES.EXECUTION_NOT_FOUND, { ref: String(ref) });
export const executionNotReady = (message, details) => failure(409, message, MES_CORE_ERROR_CODES.EXECUTION_NOT_READY, details);
export const executionState = (message, details) => failure(409, message, MES_CORE_ERROR_CODES.EXECUTION_STATE, details);
export const invalidExecution = (message, details) => failure(422, message, MES_CORE_ERROR_CODES.INVALID_EXECUTION, details);

export const trackingConflict = (message, details) => failure(409, message, MES_CORE_ERROR_CODES.TRACKING_CONFLICT, details);
export const invalidTracking = (message, details) => failure(422, message, MES_CORE_ERROR_CODES.INVALID_TRACKING, details);
export const identityNotFound = (ref) => failure(404, "Serial or lot not found", MES_CORE_ERROR_CODES.IDENTITY_NOT_FOUND, { ref: String(ref) });
export const identityConflict = (message, details) => failure(409, message, MES_CORE_ERROR_CODES.IDENTITY_CONFLICT, details);
export const invalidIdentity = (message, details) => failure(422, message, MES_CORE_ERROR_CODES.INVALID_IDENTITY, details);
export const inventoryNotFound = (what, ref) => failure(404, `${what} not found`, MES_CORE_ERROR_CODES.INVENTORY_NOT_FOUND, { ref: String(ref) });
export const inventoryConflict = (message, details) => failure(409, message, MES_CORE_ERROR_CODES.INVENTORY_CONFLICT, details);
export const serviceNotFound = (what, ref) => failure(404, `${what} not found`, MES_CORE_ERROR_CODES.SERVICE_NOT_FOUND, { ref: String(ref) });
export const serviceConflict = (message, details) => failure(409, message, MES_CORE_ERROR_CODES.SERVICE_CONFLICT, details);
export const procurementNotFound = (what, ref) => failure(404, `${what} not found`, MES_CORE_ERROR_CODES.PROCUREMENT_NOT_FOUND, { ref: String(ref) });
export const procurementConflict = (message, details) => failure(409, message, MES_CORE_ERROR_CODES.PROCUREMENT_CONFLICT, details);
export const invalidProcurement = (message, details) => failure(422, message, MES_CORE_ERROR_CODES.INVALID_PROCUREMENT, details);
export const dispatchNotFound = (what, ref) => failure(404, `${what} not found`, MES_CORE_ERROR_CODES.DISPATCH_NOT_FOUND, { ref: String(ref) });
export const dispatchConflict = (message, details) => failure(409, message, MES_CORE_ERROR_CODES.DISPATCH_CONFLICT, details);
export const invalidDispatch = (message, details) => failure(422, message, MES_CORE_ERROR_CODES.INVALID_DISPATCH, details);
export const invalidService = (message, details) => failure(422, message, MES_CORE_ERROR_CODES.INVALID_SERVICE, details);
export const invalidInventory = (message, details) => failure(422, message, MES_CORE_ERROR_CODES.INVALID_INVENTORY, details);
export const qualityNotFound = (what, ref) => failure(404, `${what} not found`, MES_CORE_ERROR_CODES.QUALITY_NOT_FOUND, { ref: String(ref) });
export const qualityConflict = (message, details) => failure(409, message, MES_CORE_ERROR_CODES.QUALITY_CONFLICT, details);
export const invalidQuality = (message, details) => failure(422, message, MES_CORE_ERROR_CODES.INVALID_QUALITY, details);
export const invalidIntake = (message, details) => failure(422, message, MES_CORE_ERROR_CODES.INVALID_INTAKE, details);

export const scheduleRunNotFound = (ref) => failure(404, "Schedule run not found", "MES_SCHEDULE_RUN_NOT_FOUND", { ref: String(ref) });
