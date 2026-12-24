// Helpers in People and roles (D17): each department's helper with its name and colour, and a live preview of how it looks. Renaming is the customer's
// choice (the setting helpers.renaming, off by default); without it the list is read-only and says where to turn it on.
import * as React from "react";
import { places as placesApi } from "../api.js";
import { Helper } from "./Helper.tsx";
import { forgetHelperSettings } from "./HelperCard.tsx";

export function HelperSettings() {
  const [data, setData] = React.useState<any>(null);
  const [draft, setDraft] = React.useState<Record<string, { helper_name: string; helper_color: string }>>({});
  const [message, setMessage] = React.useState("");
  const [error, setError] = React.useState("");
  React.useEffect(() => { Promise.resolve().then(() => placesApi.helpers()).then((d: any) => { if (!d?.places) return; setData(d); setDraft(Object.fromEntries(d.places.map((p: any) => [p.key, { helper_name: p.helper_name, helper_color: p.helper_color }]))); }).catch((e: any) => setError(e?.message ?? "The helpers could not be read.")); }, []);
  if (error && !data) return <p className="error" role="alert">{error}</p>;
  if (!data) return null;
  const changed = data.places.filter((p: any) => draft[p.key] && (draft[p.key].helper_name !== p.helper_name || draft[p.key].helper_color !== p.helper_color));
  const save = async () => {
    setError(""); setMessage("");
    try {
      const out = await placesApi.saveHelpers(changed.map((p: any) => ({ key: p.key, ...draft[p.key] })));
      setData(out);
      forgetHelperSettings();
      setMessage("Saved. Every helper card uses the new names now.");
    } catch (e: any) { setError(e?.message ?? "The helpers could not be saved."); }
  };
  return (
    <section className="panel" aria-label="Helpers" data-helper-settings>
      <h3>Helpers</h3>
      <p className="sub">Each department has a helper that says its suggestions. Helpers suggest; nothing changes until a person says yes.
        {data.renaming ? "" : " Renaming is switched off for your company (setting helpers.renaming)."}</p>
      <ul className="flex flex-col gap-2">
        {data.places.map((p: any) => {
          const d = draft[p.key] ?? { helper_name: p.helper_name, helper_color: p.helper_color };
          return (
            <li key={p.key} className="flex flex-wrap items-center gap-3" data-helper-row={p.key}>
              <Helper color={d.helper_color} name={d.helper_name} plain={data.style === "plain"} size={40} />
              <span style={{ minWidth: 140 }}>{p.name}</span>
              {data.renaming ? (
                <>
                  <input aria-label={`Helper of the ${p.name}`} value={d.helper_name} maxLength={40} onChange={(e) => setDraft({ ...draft, [p.key]: { ...d, helper_name: e.target.value } })} />
                  <select aria-label={`Colour of the ${p.name}'s helper`} value={d.helper_color.toUpperCase()} onChange={(e) => setDraft({ ...draft, [p.key]: { ...d, helper_color: e.target.value } })}>
                    {data.palette.map((c: string) => <option key={c} value={c.toUpperCase()}>{c.toUpperCase()}</option>)}
                  </select>
                </>
              ) : <b>{d.helper_name}</b>}
            </li>
          );
        })}
      </ul>
      {data.renaming ? <button className="btn" disabled={!changed.length} onClick={save}>Save the helpers</button> : null}
      {message ? <p className="sub" role="status">{message}</p> : null}
      {error ? <p className="error" role="alert">{error}</p> : null}
    </section>
  );
}
export default HelperSettings;
