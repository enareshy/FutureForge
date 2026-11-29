import { useCallback, useEffect, useRef, useState } from "react";
import { normalizeError } from "../../errors.js";

// Submit lifecycle for a form: client validation, one request at a time, and server
// validation errors mapped back onto the fields.
//
//   const f = useFormSubmit({ validate, onSubmit });
//   <Form onSubmit={f.handleSubmit} submitting={f.submitting} fieldErrors={f.fieldErrors} ... />
//
// validate()  -> { fieldName: "message" } (empty/falsy entries ignored). Client checks are a
//                convenience only; the server stays authoritative and its errors are shown too.
// onSubmit()  -> the request. A thrown error is normalised: per-field messages go to
//                `fieldErrors` (renamed through `fieldMap`: serverName -> formName) and the whole
//                error goes to `formError` for <ErrorNotice>.
// A ref guards against duplicate submits (double click, Enter key repeat) independent of state.
export default function useFormSubmit({ validate, onSubmit, method = "POST", fieldMap = {} }) {
  const [submitting, setSubmitting] = useState(false);
  const [fieldErrors, setFieldErrors] = useState({});
  const [formError, setFormError] = useState(null);
  const [focusSignal, setFocusSignal] = useState(0);
  const busy = useRef(false);
  const mounted = useRef(true);
  const latest = useRef({ validate, onSubmit, fieldMap });
  latest.current = { validate, onSubmit, fieldMap };

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const handleSubmit = useCallback(
    async (event) => {
      event?.preventDefault?.();
      if (busy.current) return false;
      setFormError(null);

      const found = latest.current.validate?.() || {};
      const clientErrors = Object.fromEntries(Object.entries(found).filter(([, message]) => message));
      if (Object.keys(clientErrors).length) {
        setFieldErrors(clientErrors);
        setFocusSignal((n) => n + 1);
        return false;
      }
      setFieldErrors({});

      busy.current = true;
      setSubmitting(true);
      try {
        await latest.current.onSubmit();
        return true;
      } catch (err) {
        if (mounted.current) {
          const { fields } = normalizeError(err, { method });
          const map = latest.current.fieldMap;
          setFieldErrors(Object.fromEntries(Object.entries(fields || {}).map(([k, v]) => [map[k] || k, v])));
          setFormError(err);
          setFocusSignal((n) => n + 1);
        }
        return false;
      } finally {
        busy.current = false;
        if (mounted.current) setSubmitting(false);
      }
    },
    [method]
  );

  const clearFieldError = useCallback((name) => {
    setFieldErrors((prev) => {
      if (!prev[name]) return prev;
      const { [name]: _drop, ...rest } = prev;
      return rest;
    });
  }, []);

  const reset = useCallback(() => {
    setFieldErrors({});
    setFormError(null);
  }, []);

  return { handleSubmit, submitting, fieldErrors, formError, focusSignal, clearFieldError, setFieldErrors, reset };
}
