// The place card (D16): what goes on in one department and one thing to do. The helper says it in one sentence (the tower's reason, or the top quest's
// impact); the main button is the top quest's own action or "Open <place>"; a second, quick action when the top quest has a one-step action without a form;
// Show the details opens the place's own screen. Nothing runs here by itself.
import * as React from "react";
import { Link } from "react-router-dom";
import { Badge, Button, WORDS } from "../ui/index.ts";
import { Helper } from "./Helper.tsx";
import { sentBackWords, waitingWords, type PlaceView } from "./placesModel.ts";

const TONE: Record<string, "good" | "attention" | "alert"> = { ok: "good", attention: "attention", alert: "alert" };
export const HELPER_LINE = "Helpers suggest; nothing changes until you say yes. Every move is saved in the digital thread.";

/** Where the main button goes: an event's quest, a quest's own screen, or the place's screen. */
export function mainTarget(p: PlaceView): { label: string; to: string } {
  const q = p.top_quest;
  // D18: an event is played as the event quest
  if (q?.kind === "event" && q.source?.type === "plan_alert") return { label: "Play this event", to: `/events/${q.source.id}` };
  // a quote sent back to you: open the quote itself, to change it and send it again
  if (q?.source?.type === "sales_quote_sent_back" && q.source.link) return { label: "Open the quote", to: q.source.link };
  const screen = (q?.actions ?? []).find((a: any) => (a.method ?? "POST") === "GET" && String(a.path ?? "").startsWith("/") && !String(a.path).startsWith("/api/"));
  if (q && screen) return { label: screen.label, to: screen.path };
  if (q) return { label: "Open the quest", to: `/quests?open=${encodeURIComponent(q.key)}` };
  return { label: `Open ${p.name}`, to: p.route };
}

/** A one-step action of the top quest that needs no comment or form (dismiss, mark as read): offered as the quick second button. */
export function quickAction(p: PlaceView): any | null {
  return (p.top_quest?.actions ?? []).find((a: any) => (a.method ?? "POST") !== "GET" && !a.comment && !a.confirm) ?? null;
}

export function PlaceCard({ place, onQuick, plainHelpers = false, busy = false }: { place: PlaceView; onQuick?: (action: any) => void; plainHelpers?: boolean; busy?: boolean }) {
  const main = mainTarget(place);
  const quick = quickAction(place);
  if (place.restricted) {
    return (
      <div className="flex flex-col gap-3" data-place-card={place.key}>
        <h2 className="font-heading text-2xl font-semibold">{place.name}</h2>
        <p className="text-muted">This department is not shared with you.</p>
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-4" data-place-card={place.key}>
      <div className="flex items-center gap-3">
        <Helper color={place.helper.color} name={place.helper.name} plain={plainHelpers} size={64} />
        <div>
          <h2 className="font-heading text-2xl font-semibold">{place.name}</h2>
          <div className="flex items-center gap-2"><Badge tone={TONE[place.light]}>{place.light_word}</Badge>{place.quest_count ? <span className="text-sm text-muted">{place.quest_count} quest{place.quest_count === 1 ? "" : "s"}</span> : null}</div>
        </div>
      </div>
      {place.sent_back ? <Link to="/quotes?view=sent-back-to-me" className="font-semibold text-danger" data-sent-back={place.sent_back}>{sentBackWords(place.sent_back)}</Link> : null}
      {place.sent_back_waiting ? <Link to="/quotes?view=Rejected" className="font-semibold text-muted" data-sent-back-waiting={place.sent_back_waiting}>{waitingWords(place.sent_back_waiting)}</Link> : null}
      <blockquote className="rounded-ui border border-border bg-surface-2 p-3" data-helper-says>
        <span className="text-sm font-semibold text-muted">{place.helper.name} says</span>
        <p className="mt-1">“{place.say}”</p>
      </blockquote>
      <div className="flex flex-wrap gap-2">
        <Button asChild size="large" data-main-action><Link to={main.to}>{main.label}</Link></Button>
        {quick && onQuick ? <Button variant="secondary" size="large" disabled={busy} onClick={() => onQuick(quick)} data-quick-action>{quick.label}</Button> : null}
        <Button asChild variant="ghost" size="large"><Link to={place.route}>{WORDS.showDetails}</Link></Button>
      </div>
      <p className="text-sm text-muted">{HELPER_LINE}</p>
    </div>
  );
}
export default PlaceCard;
