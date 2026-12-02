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
