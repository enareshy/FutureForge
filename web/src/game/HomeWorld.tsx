// The factory as home (D16): a persona user opens FutureForge into their own factory, live in 3D, with each department as a place that glows by how it is
// doing and carries quest marks. Selecting a place moves the camera to it and opens its card; the quest log sits beside it. Without WebGL, below the speed
// target, or on a phone, the same places are drawn on the flat map. This screen reads only: every button goes to the module that owns the work.
import * as React from "react";
import { Link } from "react-router-dom";
import { layouts, places as placesApi, myWork, personas as personasApi } from "../api.js";
import { Button, Card, Sheet, SheetContent, WORDS, cn, useLayout } from "../ui/index.ts";
import { QuestLog } from "../quests/QuestLog.tsx";
import { questRequest } from "../quests/model.ts";
import { useLive } from "../live/useLive.ts";
import { PlaceCard } from "./PlaceCard.tsx";
import { QuickDecisions } from "./QuickDecisions.tsx";
import { PlaceMap } from "./PlaceMap.tsx";
import { canDraw3D, outlineBox, startView, type PlaceView } from "./placesModel.ts";
import "./game.css";
import { XpBar, gameHidden } from "./MePage.tsx";

const LiveMode = React.lazy(() => import("../factory3d/LiveMode.jsx"));
const PlaceLayer = React.lazy(() => import("./PlaceLayer.jsx"));
const AiChat = React.lazy(() => import("../pages/AiChatPage.jsx"));

interface Props {
  me: any;
  persona?: { code: string; name: string } | null;
  brand?: { name: string; logo_url: string; accent_color: string } | null;
  isAdmin?: boolean;
  /** The persona's cards (PersonaHome), shown under the factory. */
  cards?: React.ReactNode;
  /** Tests force a view; otherwise it follows the setting and the device. */
  forceView?: "3d" | "flat";
}

/** The 3D factory with its places: the D9 Live scene of the site, plus the place layer. */
function World3D({ site, places, selected, onSelect, apiRef }: { site: any; places: PlaceView[]; selected: string | null; onSelect: (k: string) => void; apiRef: any }) {
  const [mods, setMods] = React.useState<any>(null);
  React.useEffect(() => {
    let alive = true;
    Promise.all([import("../factory3d/library.js"), import("../factory3d/quality.js")]).then(([lib, q]: any[]) => alive && setMods({ useLibrary: lib.useLibrary, quality: q.qualityTier() })).catch(() => undefined);
    return () => { alive = false; };
  }, []);
  if (!mods) return <p className="text-muted" role="status">Loading the factory…</p>;
  return <World3DInner site={site} places={places} selected={selected} onSelect={onSelect} apiRef={apiRef} useLibrary={mods.useLibrary} quality={mods.quality} />;
}
function World3DInner({ site, places, selected, onSelect, apiRef, useLibrary, quality }: any) {
  const lib = useLibrary();
  return (
    <React.Suspense fallback={<p className="text-muted" role="status">Loading the factory…</p>}>
      <div className="game-world" data-testid="home-world-3d">
        <LiveMode site={site} lib={lib} quality={quality} apiRef={apiRef} compact
          extra={<React.Suspense fallback={null}><PlaceLayer places={places} selected={selected} onSelect={onSelect} /></React.Suspense>} />
      </div>
    </React.Suspense>
  );
}

export function HomeWorld({ me, persona, brand, isAdmin = false, cards, forceView }: Props) {
  const layout = useLayout();
  const [data, setData] = React.useState<any>(null);
  const [error, setError] = React.useState("");
  const [selected, setSelected] = React.useState<string | null>(null);
  const [plan, setPlan] = React.useState<{ floor: any; objects: any[] } | null>(null);
  const [view, setView] = React.useState<"3d" | "flat" | null>(forceView ?? null);
  const [tab, setTab] = React.useState<"factory" | "quests">("factory");
  const [ask, setAsk] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  const [game, setGame] = React.useState<any>(null);
  React.useEffect(() => { Promise.resolve().then(() => personasApi.game()).then(setGame).catch(() => setGame(null)); }, []);
  const showGame = Boolean(game?.enabled) && !gameHidden();
  const apiRef = React.useRef<any>(null);

  const load = React.useCallback(async () => {
    try { setData(await placesApi.list()); setError(""); } catch (e: any) { setError(e?.message ?? WORDS.couldNotLoad); }
  }, []);
  React.useEffect(() => { void load(); }, [load]);
  useLive("quest.changed", () => void load());
  useLive("alert.raised", () => void load());
  useLive("alert.cleared", () => void load());

  React.useEffect(() => {
    if (!data || view) return;
    setView(startView(data.view, layout, canDraw3D()));
  }, [data, view, layout]);

  const site = data?.site ?? null;
  const places: PlaceView[] = data?.places ?? [];
  const onMap = places.some((p) => p.outline);
  React.useEffect(() => {
    if (view !== "flat" || !site?.published || plan) return;
    layouts.published(site.id).catch(() => placesApi.scene(site.id)).then((r: any) => setPlan(r?.layout ? { floor: r.layout.floor, objects: r.layout.objects ?? [] } : null)).catch(() => setPlan(null));
  }, [view, site, plan]);

  const selectPlace = (key: string | null) => {
    setSelected(key);
    const p = places.find((x) => x.key === key);
    if (p?.outline && apiRef.current?.fit) apiRef.current.fit([outlineBox(p.outline)]);
    if (key && layout === "phone") setTab("factory");
  };
  const place = places.find((p) => p.key === selected) ?? null;
  const quick = async (action: any) => {
    setBusy(true);
    try { await myWork.perform(questRequest(action)); await load(); } catch (e: any) { setError(e?.message ?? "That could not be done."); } finally { setBusy(false); }
  };

  const first = String(me?.display_name ?? "").split(" ")[0];
  const goal = data?.team_goal?.on_time;
  const hud = (
    <header className="flex flex-wrap items-center gap-3 rounded-ui border border-border bg-surface px-4 py-3" data-hud>
      {brand?.logo_url ? <img src={brand.logo_url} alt="" className="h-9 w-9 rounded-lg object-contain" /> : null}
      <span className="font-heading text-lg font-semibold">{brand?.name || "FutureForge"}</span>
      <span className="mx-1 hidden h-6 w-px bg-border sm:block" aria-hidden />
      <span aria-hidden className="flex h-9 w-9 items-center justify-center rounded-full bg-accent font-bold text-accent-foreground">{(first || "?").slice(0, 1).toUpperCase()}</span>
      <span className="min-w-0">
        <span className="block font-semibold">{me?.display_name}</span>
        {persona ? <span className="block text-sm text-muted">{persona.name}</span> : null}
      </span>
      <span className="flex-1" />
      {showGame && game?.level ? <XpBar level={game.level} /> : null}
      {showGame && data?.points_today != null ? <span className="font-semibold" data-points-today><span className="text-gold">+{data.points_today}</span> <span className="text-sm text-muted">points today</span></span> : null}
      {goal && goal.value != null ? (
        <span className="text-sm" data-team-goal>Team goal: <b>{goal.value}%</b> on time{goal.target != null ? <span className="text-muted"> (target {goal.target}%)</span> : null}</span>
      ) : null}
      {isAdmin ? <Button asChild variant="ghost" data-control-room-link><Link to="/control-room">Control room</Link></Button> : null}
      <Button variant="secondary" onClick={() => setAsk(true)} data-ask-helper>Ask a helper</Button>
    </header>
  );

  const emptyState = (
    <Card className="flex flex-col gap-4" data-home-empty>
      <h2 className="font-heading text-2xl font-semibold">Your factory is not drawn yet</h2>
      <p className="text-muted">Until it is, your departments are listed here. {isAdmin ? "Draw the factory once, and everyone sees their work in it." : "Your administrator can draw it in the layout editor."}</p>
      {isAdmin ? <Button asChild size="large" className="self-start"><Link to="/factory?mode=edit">Draw your factory</Link></Button> : null}
      <PlaceMap floor={null} places={places} selected={selected} onSelect={selectPlace} />
    </Card>
  );

  const world = !data ? <p className="text-muted" role="status">{error || WORDS.loading}</p>
    : !site?.published && !onMap ? emptyState
    : view === "3d" ? (
      <div className="flex flex-col gap-2">
        <World3D site={site} places={places} selected={selected} onSelect={selectPlace} apiRef={apiRef} />
        <div className="flex justify-end"><Button variant="ghost" onClick={() => setView("flat")} data-show-flat>Show the flat map</Button></div>
      </div>
    ) : (
      <div className="flex flex-col gap-2">
        <PlaceMap floor={plan?.floor ?? null} objects={plan?.objects ?? []} places={places} selected={selected} onSelect={selectPlace} />
        {canDraw3D() ? <div className="flex justify-end"><Button variant="secondary" onClick={() => setView("3d")} data-show-3d>Show in 3D</Button></div> : null}
      </div>
    );

  const side = place ? (
    <div className="flex flex-col gap-3">
      <Button variant="ghost" className="self-start" onClick={() => selectPlace(null)}>Back to the quests</Button>
      <PlaceCard place={place} onQuick={quick} busy={busy} />
    </div>
  ) : (
    <QuestLog me={me} compact onSelect={(q) => { if (q) setSelected(q.place); }} />
  );

  return (
    <div className="mx-auto flex w-full max-w-[1800px] flex-col gap-4" data-home-world data-layout={layout}>
      {hud}
      {error && data ? <p role="alert" className="text-danger">{error}</p> : null}
      {layout === "phone" ? (
        <>
          {/* D20: a phone opens to the person's quick decisions */}
          <QuickDecisions me={me} />
          <div role="tablist" aria-label="Home" className="grid grid-cols-2 gap-2">
            <Button role="tab" aria-selected={tab === "factory"} variant={tab === "factory" ? "primary" : "secondary"} onClick={() => setTab("factory")}>Factory</Button>
            <Button role="tab" aria-selected={tab === "quests"} variant={tab === "quests" ? "primary" : "secondary"} onClick={() => setTab("quests")}>{WORDS.quests}</Button>
          </div>
          {tab === "factory" ? <>{world}{place ? <Card>{<PlaceCard place={place} onQuick={quick} busy={busy} />}</Card> : null}</> : <QuestLog me={me} compact onSelect={(q) => { if (q) { setSelected(q.place); setTab("factory"); } }} />}
        </>
      ) : layout === "tablet" ? (
        <>
          {world}
          {place ? <Card><PlaceCard place={place} onQuick={quick} busy={busy} /></Card> : null}
          <QuestLog me={me} compact onSelect={(q) => { if (q) setSelected(q.place); }} />
        </>
      ) : (
        <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_380px] lg:items-start">
          <div className="min-w-0">{world}</div>
          <aside className="rounded-ui border border-border bg-surface p-4" aria-label={place ? place.name : WORDS.todaysQuests} data-home-side>{side}</aside>
        </div>
      )}
      {cards ? <section aria-label="Your numbers" className="mt-2">{cards}</section> : null}
      <Sheet open={ask} onOpenChange={setAsk}>
        <SheetContent title="Ask a helper" className={cn(layout === "laptop" && "inset-x-auto right-0 top-0 h-full max-h-none w-[480px] rounded-none rounded-l-ui")}>
          <p className="mb-3 text-sm text-muted">{place ? `About the ${place.name}. ` : ""}Helpers suggest; nothing changes until you say yes.</p>
          <React.Suspense fallback={<p className="text-muted">{WORDS.loading}</p>}><AiChat initialContext={place?.top_quest?.thread_ref ? [{ type: place.top_quest.thread_ref.type, id: place.top_quest.thread_ref.id, title: place.top_quest.title }] : null} /></React.Suspense>
        </SheetContent>
      </Sheet>
    </div>
  );
}
export default HomeWorld;
