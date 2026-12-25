// Quick decisions on the phone (D20): the person's decisions and suggestions from the quest log, biggest first, each as a card: the helper, the due chip,
// the title as a question, three facts from the source, Yes as the main button (worded from the action), and Other moves or Show the details. Yes is the
// same call the quest log makes (the module's own decision endpoint, the AI service's own approve). Smaller items are rows below.
import * as React from "react";
import { Link, useNavigate } from "react-router-dom";
import { myWork, quests as questsApi } from "../api.js";
import { ai } from "../aiApi.js";
import { useLive } from "../live/useLive.ts";
import { Badge, Button, Card, WORDS } from "../ui/index.ts";
import { questRequest, suggestionQuest, type Quest } from "../quests/model.ts";
import { Helper } from "./Helper.tsx";
import { helperFor, useHelperSettingsSafe } from "./quickHelpers.ts";

const asQuestion = (title: string) => (title.endsWith("?") ? title : /^(approve|decide|review|commit|accept)/i.test(title) ? `${title}?` : `${title}: what do you say?`);

export function QuickDecisions({ me }: { me?: any }) {
  const navigate = useNavigate();
  const settings = useHelperSettingsSafe();
  const [items, setItems] = React.useState<Quest[] | null>(null);
  const [results, setResults] = React.useState<Record<string, string>>({});
  const load = React.useCallback(async () => {
    try {
      const feed: any = await questsApi.list();
      let agents: any[] = [];
      try { agents = ((await ai.agentApprovals({ status: "pending", limit: 50 })) as any)?.items ?? []; } catch { agents = []; }
      const all: Quest[] = [...(feed?.items ?? []), ...agents.map((a) => suggestionQuest(a, { me, place: feed?.home_place ?? "planning" }))];
      setItems(all.filter((q) => q.kind === "decision" || q.kind === "suggestion" || q.kind === "event").sort((a, b) => b.reward - a.reward));
    } catch { setItems([]); }
  }, [me]);
  React.useEffect(() => { void load(); }, [load]);
  useLive("quest.changed", () => void load());

  const yes = async (q: Quest) => {
    const a = q.actions[0];
    if (!a) return;
    try {
      if (q.kind === "event") { navigate(`/events/${q.source.id}`); return; }
      if (a.agent === "approve") await ai.approveAgentApproval(q.source.id, {});
      else if ((a.method ?? "POST") === "GET") { navigate(a.path!); return; }
      else await myWork.perform(questRequest(a));
      setResults((r) => ({ ...r, [q.key]: `${a.label}: done.` }));
      void load();
    } catch (e: any) { setResults((r) => ({ ...r, [q.key]: e?.message ?? "That could not be done." })); }
  };

  if (items === null) return <p className="text-muted">{WORDS.loading}</p>;
  const big = items.slice(0, 3);
  const rest = items.slice(3);
  return (
    <section className="flex flex-col gap-3" aria-label="Quick decisions" data-quick-decisions>
      <h2 className="font-heading text-2xl font-semibold">{items.length} quick decision{items.length === 1 ? "" : "s"}</h2>
      {!items.length ? <p className="text-muted">Nothing waits for your decision.</p> : null}
      {big.map((q) => {
        const h = helperFor(q.place, settings);
        const first = q.actions[0];
        return (
          <Card key={q.key} className="flex flex-col gap-3" data-decision={q.key}>
            <div className="flex items-center gap-3">
              <Helper color={h.helper_color} name={h.helper_name} size={44} />
              <span className="text-sm text-muted">{h.helper_name}{h.key ? `, ${h.name}` : ""}</span>
              {q.due_at ? <Badge tone={q.severity === "act" ? "alert" : "attention"}>Due {String(q.due_at).slice(0, 10)}</Badge> : null}
            </div>
            <h3 className="text-lg font-semibold">{asQuestion(q.title)}</h3>
            <dl className="grid grid-cols-3 gap-2 text-sm">
              <div><dt className="text-muted">What</dt><dd>{q.kind === "event" ? "Event" : q.kind === "suggestion" ? "Suggestion" : "Decision"}</dd></div>
              <div><dt className="text-muted">Touches</dt><dd className="truncate">{q.impact || "—"}</dd></div>
              <div><dt className="text-muted">Reward</dt><dd className="font-bold text-gold">+{q.reward}</dd></div>
            </dl>
            {results[q.key] ? <p role="status" className="font-semibold">{results[q.key]}</p> : (
              <div className="flex flex-wrap gap-2">
                {first ? <Button size="large" onClick={() => yes(q)} data-yes>{q.kind === "event" ? "Pick a move" : `Yes, ${first.label.toLowerCase()}`}</Button> : null}
                {q.kind === "event" ? <Button asChild variant="secondary" size="large"><Link to={`/events/${q.source.id}`}>Other moves</Link></Button> : q.source.link ? <Button asChild variant="ghost" size="large"><Link to={q.source.link}>{WORDS.showDetails}</Link></Button> : null}
              </div>
            )}
          </Card>
        );
      })}
      {rest.length ? (
        <ul className="flex flex-col gap-2">
          {rest.map((q) => <li key={q.key}><Link to={`/quests?open=${encodeURIComponent(q.key)}`} className="block rounded-ui border border-border p-3 no-underline">{q.title}</Link></li>)}
        </ul>
      ) : null}
    </section>
  );
}
export default QuickDecisions;
