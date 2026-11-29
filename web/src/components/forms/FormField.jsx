import React, { cloneElement, isValidElement, useId } from "react";
import { FieldError } from "../ErrorNotice.jsx";

const CHOICE_TYPES = new Set(["checkbox", "radio"]);

// A labelled form control with a required/optional marker, hint and inline error.
//
//   <FormField name="code" label="Code" required hint="Letters and digits" error={errors.code}>
//     <input value={v} onChange={...} />
//   </FormField>
//
// The control is either a single element (cloned with id/name/aria props) or a render
// function `(props) => <control {...props} />` for custom controls. The label, hint and
// error are tied to the control with htmlFor / aria-describedby / aria-invalid.
//
// readOnly: text inputs get the readOnly attribute; selects, checkboxes and radios (which
// have no readOnly) are disabled instead. `layout="inline"` puts a checkbox before its label.
export default function FormField({
  name,
  label,
  required = false,
  optionalLabel = false,
  hint,
  error,
  disabled = false,
  readOnly = false,
  layout = "stacked",
  className = "",
  children,
}) {
  const uid = useId();
  const id = `${uid}-${name || "field"}`;
  const hintId = hint ? `${id}-hint` : undefined;
  const errorId = error ? `${id}-error` : undefined;
  const describedBy = [hintId, errorId].filter(Boolean).join(" ") || undefined;

  const base = {
    id,
    name,
    required: required || undefined,
    "aria-required": required ? "true" : undefined,
    "aria-invalid": error ? "true" : undefined,
    "aria-describedby": describedBy,
  };

  let control;
  if (typeof children === "function") {
    control = children({ ...base, disabled, readOnly });
  } else if (isValidElement(children)) {
    const own = children.props || {};
    const nativeNoReadOnly =
      children.type === "select" || (children.type === "input" && CHOICE_TYPES.has(own.type));
    control = cloneElement(children, {
      ...base,
      disabled: disabled || own.disabled || (readOnly && nativeNoReadOnly) || undefined,
      readOnly: readOnly && !nativeNoReadOnly ? true : own.readOnly,
    });
  } else {
    control = children;
  }

  const marker = required ? (
    <em className="form-field-req"> (required)</em>
  ) : optionalLabel ? (
    <em className="form-field-opt"> (optional)</em>
  ) : null;

  const labelEl = (
    <label htmlFor={id} className="form-field-label">
      {label}
      {marker}
    </label>
  );

  return (
    <div
      className={`field form-field form-field-${layout}${error ? " has-error" : ""}${className ? ` ${className}` : ""}`}
      data-field={name}
    >
      {layout === "inline" ? (
        <div className="form-field-inline-row">
          {control}
          {labelEl}
        </div>
      ) : (
        <>
          {labelEl}
          {control}
        </>
      )}
      {hint ? (
        <span id={hintId} className="form-field-hint">
          {hint}
        </span>
      ) : null}
      <FieldError id={errorId} message={error} />
    </div>
  );
}
