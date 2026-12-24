// One card for every AI suggestion (D17): the department's helper says it in one or two plain sentences, with how sure it is (only what the agent returned),
// what it touches, and Yes / Change / Not now. Nothing changes until the person says yes; Yes calls exactly what the AI action queue calls (approve, then
// apply), so the change runs with the person's own permissions and the server's checks, and a refusal is shown in plain words with the server's reason.
import * as React from "react";
import { Link } from "react-router-dom";
import { ai } from "../aiApi.js";
import { places as placesApi } from "../api.js";
import { Badge, Button, cn } from "../ui/index.ts";
import { Helper } from "./Helper.tsx";
import { helperFor, howSure, noYesBecause, placeOfAction, refusalWords, touches, yesLabel, type HelperSettings } from "./helperModel.ts";

export const HELPER_PROMISE = "Nothing changes until you say yes. It runs with your permissions and is saved in the thread.";

let cached: Promise<HelperSettings | null> | null = null;
/** The customer's helpers (names, colours, style), read once per page load. */
export function useHelperSettings(): HelperSettings | null {
  const [s, setS] = React.useState<HelperSettings | null>(null);
  React.useEffect(() => {
    let alive = true;
    cached = cached ?? (async () => { try { return ((await placesApi?.helpers?.()) as HelperSettings) ?? null; } catch { return null; } })();
    cached.then((v) => alive && setS(v));
    return () => { alive = false; };
  }, []);
  return s;
}
/** For tests and after a settings change: read the helpers again. */
export function forgetHelperSettings() { cached = null; }

interface Props {
  /** An AI action (assistant action) as the AI service returns it; or an agent approval with `kind: "agent_approval"`. */
  suggestion: any;
  me?: { username?: string } | null;
  /** The place to speak for when the suggestion's own type does not say (a quest's place). */
  place?: string | null;
  /** Change: opens the proposer form or the record prefilled; without it, Change goes to the record. */
  onChange?: (s: any) => void;
  /** Not now: put it aside (a quest's snooze). */
  onNotNow?: (s: any) => void;
  /** Called after a yes went through (approved and applied), with what the server returned. */
  onDone?: (result: any) => void;
  settings?: HelperSettings | null;
  compact?: boolean;
}

export function HelperCard({ suggestion: a, me = null, place = null, onChange, onNotNow, onDone, settings: given, compact = false }: Props) {
  const loaded = useHelperSettings();
  const settings = given ?? loaded;
  const agent = a?.kind === "agent_approval";
  const where = placeOfAction(a) ?? place;
  const helper = helperFor(where, settings);
  const plain = settings?.style === "plain" || settings?.enabled === false;
  const sure = howSure(a);
  const links = touches(a);
  const blocked = noYesBecause(a, me);
  const [busy, setBusy] = React.useState(false);
  const [result, setResult] = React.useState<{ ok: boolean; text: string } | null>(null);
  const who = helper.key ? `${helper.helper_name}, your ${helper.name.toLowerCase()} helper` : helper.helper_name;
  const sentence = String(a?.summary ?? a?.expected_effect ?? a?.title ?? "").trim();
  const because = a?.expected_effect && a.expected_effect !== sentence ? String(a.expected_effect) : "";

  const yes = async () => {
    setBusy(true); setResult(null);
    try {
      let out: any;
      if (agent) out = await ai.approveAgentApproval(a.id, {});
      else {
        // the same two calls as the AI action queue: approve (unless it is approved already), then apply
        if (a.status !== "approved") await ai.approveAssistantAction(a.id, {});
        out = await ai.executeAssistantAction(a.id);
      }
      setResult({ ok: true, text: "Done. It is saved in the thread with your name." });
      onDone?.(out);
    } catch (err: any) {
      setResult({ ok: false, text: refusalWords(err) });
    } finally { setBusy(false); }
  };

  return (
    <article className={cn("flex flex-col gap-3 rounded-ui border border-border bg-surface p-4", compact && "p-3")} data-helper-card={a?.id} data-helper-place={where ?? ""}>
      <header className="flex items-center gap-3">
        <Helper color={helper.helper_color} name={plain ? (helper.name || "FutureForge") : helper.helper_name} plain={plain} size={compact ? 44 : 56} />
        <div className="min-w-0">
          <div className="font-heading text-lg font-semibold" data-helper-name>{plain ? (helper.key ? helper.name : "Suggestion") : who}</div>
          {sure ? <Badge tone="neutral" data-how-sure>{sure}</Badge> : null}
        </div>
      </header>
      <p className="text-base" data-helper-says>{plain ? sentence : `“${sentence}”`}</p>
      {because ? <p className="text-sm text-muted">{because}</p> : null}
      {links.length ? (
        <p className="text-sm" data-touches>
          <span className="text-muted">It touches: </span>
          {links.map((l, i) => <React.Fragment key={l.label}>{i ? ", " : ""}{l.to ? <Link to={l.to} className="underline">{l.label}</Link> : l.label}</React.Fragment>)}
        </p>
      ) : null}
      {result ? <p role={result.ok ? "status" : "alert"} className={cn("font-semibold", result.ok ? "text-ok" : "text-danger")}>{result.text}</p> : null}
      {blocked && !result?.ok ? <p className="text-sm text-muted" data-no-yes>{blocked}</p> : null}
      <div className="flex flex-wrap gap-2">
        {!blocked && !result?.ok ? <Button size="large" disabled={busy} onClick={yes} data-yes>{yesLabel(a)}</Button> : null}
        {!result?.ok ? (onChange ? <Button variant="secondary" size="large" onClick={() => onChange(a)} data-change>Change</Button> : links[0]?.to ? <Button asChild variant="secondary" size="large"><Link to={links[0].to!}>Change</Link></Button> : null) : null}
        {onNotNow && !result?.ok ? <Button variant="ghost" size="large" onClick={() => onNotNow(a)} data-not-now>Not now</Button> : null}
      </div>
      <p className="text-sm text-muted">{HELPER_PROMISE}</p>
    </article>
  );
}
export default HelperCard;
