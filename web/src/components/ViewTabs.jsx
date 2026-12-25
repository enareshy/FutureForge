import React from "react";
import { SavedViews } from "../ui/index.ts";

// The views of a page as the shared chips. Takes the page's own list of views in whichever shape it keeps them:
// { key, label } objects, [key, label] pairs, or plain keys (shown with a capital first letter).
const words = (s) => String(s).charAt(0).toUpperCase() + String(s).slice(1).replace(/[_-]/g, " ");

export default function ViewTabs({ tabs, value, onChange, label = "Views" }) {
  const views = tabs.map((t) => (Array.isArray(t) ? { key: t[0], label: t[1] } : typeof t === "string" ? { key: t, label: words(t) } : { key: t.key, label: t.label }));
  return (
    <div className="mb-5">
      <SavedViews label={label} views={views} value={value} onChange={onChange} />
    </div>
  );
}
