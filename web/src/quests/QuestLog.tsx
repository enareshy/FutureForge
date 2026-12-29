// The quest log (D15): everything waiting for this person, from whichever module raised it, as quests: events first, then today's missions and single
// quests. Each quest opens in a side panel (a sheet on a tablet or phone) with what happened, what it touches, the actions the owning module offers, Show the
// details (the record's own page) and Not now (hidden until tomorrow). Decisions run through the same calls and dialog My work uses.
import * as React from "react";
import { Link, useNavigate } from "react-router-dom";
import { myWork, quests as questsApi } from "../api.js";
import { ai } from "../aiApi.js";
import DecisionDialog from "../mywork/DecisionDialog.jsx";
import { useLive } from "../live/useLive.ts";
import { Badge, Button, Sheet, SheetContent, WORDS, cn, useLayout } from "../ui/index.ts";
import { HelperCard } from "../game/HelperCard.tsx";
import { opensScreen, questOrder, questRequest, suggestionQuest, type Quest, type QuestAction } from "./model.ts";
import { localStamp } from "../ui/time.ts";

interface Props {
  /** Only this place's quests (D16 puts the log beside the factory and filters it by the selected place). */
  place?: string | null;
  /** Called when a quest is selected (D16 selects its place in the world). */
  onSelect?: (q: Quest | null) => void;
  /** The signed-in person (for "your own request" on AI suggestions). */
  me?: any;
  /** Embedded beside something else: the detail always opens as a sheet. */
  compact?: boolean;
  /** The quest to open first (a link to /quests?open=<key>). */
  initialKey?: string | null;
}

const KIND_WORD: Record<string, string> = { event: "Event", decision: "Decision", task: "Task", suggestion: "Suggestion", info: "For your information" };
const SEVERITY: Record<string, { word: string; tone: "alert" | "attention" | "neutral" }> = { act: { word: "Act now", tone: "alert" }, look: { word: "Have a look", tone: "attention" }, ok: { word: "When you can", tone: "neutral" } };

function Tile({ q }: { q: Quest }) {
  const event = q.kind === "event";
  return (
    <span
      aria-hidden
      className={cn("flex h-11 w-11 shrink-0 items-center justify-center rounded-xl text-lg font-bold", event ? "bg-danger text-danger-foreground" : q.kind === "decision" || q.kind === "suggestion" ? "bg-accent text-accent-foreground" : "bg-surface-2 text-foreground")}
    >
      {event ? "!" : q.kind === "decision" ? "?" : q.kind === "suggestion" ? "✦" : q.kind === "info" ? "i" : "✓"}
    </span>
  );
}

function Row({ q, selected, onOpen, rewards = true }: { q: Quest; selected: boolean; onOpen: () => void; rewards?: boolean }) {
  const sub = q.progress ? `${q.progress.cleared} cleared · ${q.progress.remaining} left` : q.impact;
  return (
    <li>
      <button
        type="button"
        onClick={onOpen}
        aria-current={selected ? "true" : undefined}
        className={cn("flex w-full items-center gap-3 rounded-ui border px-3 py-3 text-left transition-colors", selected ? "border-accent bg-surface-2" : "border-border bg-surface hover:border-accent")}
        data-quest={q.key}
        data-kind={q.kind}
      >
        <Tile q={q} />
        <span className="min-w-0 flex-1">
          <span className="flex items-center gap-2">
            <span className="truncate font-semibold">{q.title}</span>
          </span>
          <span className="mt-0.5 block truncate text-sm text-muted">{KIND_WORD[q.kind]}{sub ? ` · ${sub}` : ""}</span>
          {q.progress ? (
            <span className="mt-1.5 block h-1.5 overflow-hidden rounded-full bg-surface-2" role="progressbar" aria-label={`${q.title}: ${Math.round(q.progress.share * 100)}% cleared`} aria-valuenow={Math.round(q.progress.share * 100)} aria-valuemin={0} aria-valuemax={100}>
              <span className="block h-full bg-ok" style={{ width: `${Math.round(q.progress.share * 100)}%` }} />
            </span>
          ) : null}
        </span>
        {rewards && q.reward > 0 ? <span className="shrink-0 font-bold text-gold" aria-label={`${WORDS.reward}: ${q.reward} points`}>+{q.reward}</span> : null}
      </button>
    </li>
  );
}

function Detail({ q, busy, message, onAction, onNotNow, onDetails, me, onDone }: { q: Quest; busy: boolean; message: string; onAction: (a: QuestAction) => void; onNotNow: () => void; onDetails: () => void; me?: any; onDone?: () => void }) {
  const sev = SEVERITY[q.severity] ?? SEVERITY.ok;
  // D17: an AI suggestion is said by its department's helper, with Yes / Change / Not now
  if (q.kind === "suggestion" && q.agent) {
    return (
      <div className="flex flex-col gap-3" data-quest-detail={q.key}>
        <HelperCard suggestion={{ ...q.agent, kind: "agent_approval", summary: q.agent.expected_effect || q.title, expected_effect: "" }} me={me} place={q.place} onNotNow={onNotNow} onDone={onDone} />
        {q.source.link ? <Button variant="ghost" className="self-start" onClick={onDetails} data-show-details>{WORDS.showDetails}</Button> : null}
      </div>
    );
  }
  const fromHelper = q.source.module === "helpers";
  return (
    <div className="flex flex-col gap-4" data-quest-detail={q.key}>
      {fromHelper ? <p className="rounded-ui border border-border bg-surface-2 p-3 text-sm" data-helper-suggestion><b>{(q as any).helper_name ?? "Your helper"} suggests.</b> Nothing changes until you say yes: the button opens the screen, and the decision stays yours.</p> : null}
      <div className="flex flex-wrap items-center gap-2">
        <Badge tone={q.kind === "event" ? "alert" : sev.tone}>{KIND_WORD[q.kind]}</Badge>
        <Badge tone={sev.tone}>{sev.word}</Badge>
        {q.reward > 0 ? <span className="font-bold text-gold">+{q.reward} points</span> : null}
      </div>
      <section>
        <h3 className="text-sm font-semibold text-muted">What happened</h3>
        <p className="text-lg font-semibold">{q.title}</p>
      </section>
      {q.impact ? (
        <section>
          <h3 className="text-sm font-semibold text-muted">What it touches</h3>
          <p>{q.impact}</p>
        </section>
      ) : null}
      {q.due_at ? <p className="text-sm text-muted">Due {localStamp(q.due_at)}</p> : null}
      {q.progress ? <p className="text-sm text-muted">{q.progress.cleared} cleared today, {q.progress.remaining} still to do.</p> : null}
      {message ? <p role="status" className="font-semibold">{message}</p> : null}
      <div className="flex flex-wrap gap-2">
        {q.actions.map((a, i) => (
          <Button key={a.id} variant={i === 0 ? "primary" : a.id === "reject" ? "danger" : "secondary"} size="large" disabled={busy} onClick={() => onAction(a)} data-action={a.id}>{a.label}</Button>
        ))}
      </div>
      <div className="flex flex-wrap gap-2 border-t border-border pt-3">
        {q.source.link ? <Button variant="ghost" onClick={onDetails} data-show-details>{WORDS.showDetails}</Button> : null}
        {/* D19: a quest about customer orders opens their road */}
        {(q.thread_ref?.orders ?? []).slice(0, 3).map((o) => <Button key={o} asChild variant="ghost"><Link to={`/orders/${encodeURIComponent(o)}`}>Road of {o}</Link></Button>)}
        <Button variant="ghost" onClick={onNotNow} disabled={busy} data-not-now>{WORDS.notNow}</Button>
      </div>
    </div>
  );
}

export function QuestLog({ place = null, onSelect, me = null, compact = false, initialKey = null }: Props) {
  const layout = useLayout();
  const navigate = useNavigate();
  const [data, setData] = React.useState<any>(null);
  const [agents, setAgents] = React.useState<{ items: any[]; status: "ok" | "error" | "forbidden" }>({ items: [], status: "ok" });
  const [error, setError] = React.useState("");
  const [selectedKey, setSelectedKey] = React.useState<string | null>(initialKey);
  const [hidden, setHidden] = React.useState<Set<string>>(new Set());
  const [dialog, setDialog] = React.useState<{ q: Quest; a: QuestAction } | null>(null);
  const [busy, setBusy] = React.useState(false);
  const [message, setMessage] = React.useState("");

  const load = React.useCallback(async () => {
    try { setData(await questsApi.list(place || undefined)); setError(""); } catch (e: any) { setError(e?.message ?? WORDS.couldNotLoad); }
    try {
      const page: any = await ai.agentApprovals({ status: "pending", limit: 100 });
      setAgents({ items: page?.items ?? [], status: "ok" });
    } catch (e: any) {
      // the AI service may be off for this customer or this person: no suggestions, and a marker only when it failed
      setAgents({ items: [], status: e?.status === 403 || e?.status === 404 ? "forbidden" : "error" });
    }
  }, [place]);
  React.useEffect(() => { void load(); }, [load]);
  useLive("quest.changed", () => void load());

  const items: Quest[] = React.useMemo(() => {
    const server: Quest[] = data?.items ?? [];
    const home = data?.home_place ?? "planning";
    const suggestions = agents.items.map((a) => suggestionQuest(a, { me, place: home })).filter((q) => !place || q.place === place);
    return [...server, ...suggestions].filter((q) => !hidden.has(q.key)).sort(questOrder);
  }, [data, agents, hidden, place, me]);
  const selected = items.find((q) => q.key === selectedKey) ?? null;
  const select = (q: Quest | null) => { setSelectedKey(q?.key ?? null); setMessage(""); onSelect?.(q); };

  const problems = [
    ...Object.entries(data?.sources ?? {}).filter(([, s]: any) => s?.status === "error").map(([, s]: any) => s.label),
    ...(agents.status === "error" ? ["AI suggestions"] : []),
  ];

  const run = async (q: Quest, a: QuestAction, comment = "") => {
    setBusy(true); setMessage("");
    try {
      if (a.agent === "approve") await ai.approveAgentApproval(q.source.id, comment.trim() ? { reason: comment.trim() } : {});
      else if (a.agent === "reject") await ai.rejectAgentApproval(q.source.id, { reason: comment.trim() });
      else await myWork.perform(questRequest(a, comment));
      setMessage(`${a.label}: done.`);
      setDialog(null);
      await load();
    } finally { setBusy(false); }
  };
  const onAction = (q: Quest, a: QuestAction) => {
    if (opensScreen(a)) { navigate(a.path!); return; }
    if (a.confirm || a.comment || a.agent) { setDialog({ q, a }); return; }
    void run(q, a).catch((e: any) => setMessage(e?.message ?? "That could not be done."));
  };
  const notNow = async (q: Quest) => {
    setHidden((h) => new Set(h).add(q.key));
    select(null);
    try { await questsApi.snooze(q.key); } catch { /* it stays hidden on this screen; the server will show it again if it was not saved */ }
  };

  const total = items.length;
  const side = layout === "laptop" && !compact;
  const detail = selected ? <Detail q={selected} me={me} onDone={() => void load()} busy={busy} message={message} onAction={(a) => onAction(selected, a)} onNotNow={() => void notNow(selected)} onDetails={() => selected.source.link && navigate(selected.source.link)} /> : null;

  return (
    <section className={cn("flex flex-col gap-4", side && "lg:grid lg:grid-cols-[minmax(0,1fr)_380px] lg:items-start lg:gap-6")} aria-label={WORDS.todaysQuests} data-quest-log>
      <div className="flex flex-col gap-3">
        <header className="flex flex-wrap items-baseline justify-between gap-2">
          <h2 className="font-heading text-2xl font-semibold">{WORDS.todaysQuests}</h2>
          <p className="text-sm text-muted" data-quest-counts>{total} {WORDS.questOpen} · {data?.done_today ?? 0} {WORDS.questDone}</p>
        </header>
        {error ? <p role="alert" className="text-danger">{error}</p> : null}
        {problems.length ? <p role="status" className="rounded-ui border border-warn px-3 py-2 text-sm" data-source-problem>{problems.join(", ")} {WORDS.couldNotLoadSource}. What is listed may not be everything.</p> : null}
        {!data && !error ? <p className="text-muted">{WORDS.loading}</p> : null}
        {data && total === 0 ? <p className="text-muted">{WORDS.noQuests}</p> : null}
        <ul className="flex flex-col gap-2">
          {items.map((q) => <Row key={q.key} q={q} rewards={data?.rewards_shown !== false} selected={q.key === selectedKey} onOpen={() => select(q)} />)}
        </ul>
      </div>
      {side ? (
        <aside className="rounded-ui border border-border bg-surface p-5" aria-label="Quest" data-quest-panel>
          {detail ?? <p className="text-muted">Pick a quest to see what it is about and what you can do.</p>}
        </aside>
      ) : (
        <Sheet open={Boolean(selected)} onOpenChange={(open) => { if (!open) select(null); }}>
          <SheetContent title={selected ? KIND_WORD[selected.kind] : WORDS.quests}>{detail}</SheetContent>
        </Sheet>
      )}
      {dialog ? (
        <DecisionDialog
          item={{ title: dialog.q.title, key: dialog.q.key, source_label: KIND_WORD[dialog.q.kind] }}
          action={dialog.a}
          onCancel={() => setDialog(null)}
          onSubmit={(comment: string) => run(dialog.q, dialog.a, comment)}
        />
      ) : null}
    </section>
  );
}

export default QuestLog;
