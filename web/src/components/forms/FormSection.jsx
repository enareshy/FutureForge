import React from "react";

// A titled group of related fields (fieldset + legend, so assistive tech announces the group).
export default function FormSection({ title, description, className = "", children }) {
  return (
    <fieldset className={`form-section${className ? ` ${className}` : ""}`}>
      {title ? <legend>{title}</legend> : null}
      {description ? <p className="form-section-desc">{description}</p> : null}
      {children}
    </fieldset>
  );
}
