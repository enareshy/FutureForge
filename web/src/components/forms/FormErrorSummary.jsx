import React, { useEffect, useRef } from "react";

// Accessible list of everything that blocked a submit. Each item is a link that moves focus
// to its field. The summary takes focus when `focusSignal` changes (a submit attempt), not
// when individual errors clear as the user fixes them, so typing is never interrupted.
export default function FormErrorSummary({ errors = {}, labels = {}, focusSignal = 0 }) {
  const ref = useRef(null);
  const entries = Object.entries(errors).filter(([, message]) => message);

  useEffect(() => {
    if (focusSignal > 0 && entries.length) ref.current?.focus();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusSignal]);

  if (!entries.length) return null;

  function jump(event, name) {
    event.preventDefault();
    const target = event.currentTarget.closest("form")?.elements?.namedItem(name);
    const el = target && typeof target.focus === "function" ? target : target?.[0];
    el?.focus?.();
  }

  return (
    <div ref={ref} className="form-error-summary" role="alert" tabIndex={-1} aria-labelledby="form-error-summary-title">
      <strong id="form-error-summary-title">
        {entries.length === 1 ? "There is 1 problem with this form" : `There are ${entries.length} problems with this form`}
      </strong>
      <ul>
        {entries.map(([name, message]) => (
          <li key={name}>
            <a href={`#${name}`} onClick={(e) => jump(e, name)}>
              {labels[name] || name}
            </a>
            : {message}
          </li>
        ))}
      </ul>
    </div>
  );
}
