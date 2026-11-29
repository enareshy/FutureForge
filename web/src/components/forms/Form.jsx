import React from "react";
import ErrorNotice from "../ErrorNotice.jsx";
import FormErrorSummary from "./FormErrorSummary.jsx";

// <form> wrapper: turns off the browser's own validation bubbles (the shared inline messages
// replace them), shows the error summary and the form-level ErrorNotice, and can disable
// every control at once. Pair it with useFormSubmit.
export default function Form({
  onSubmit,
  submitting = false,
  disabled = false,
  fieldErrors = {},
  formError = null,
  labels = {},
  focusSignal = 0,
  errorContext = { method: "POST" },
  className = "",
  children,
  ...rest
}) {
  return (
    <form
      {...rest}
      className={`form${className ? ` ${className}` : ""}`}
      noValidate
      onSubmit={onSubmit}
      aria-busy={submitting || undefined}
    >
      <FormErrorSummary errors={fieldErrors} labels={labels} focusSignal={focusSignal} />
      {formError ? <ErrorNotice error={formError} ctx={errorContext} /> : null}
      <fieldset className="form-fieldset" disabled={disabled}>
        {children}
      </fieldset>
    </form>
  );
}
