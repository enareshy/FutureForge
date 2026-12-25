// Control tower (D11): one page for management. The five headline numbers, a strip per department with one number and a red, amber or green light, and the late
// orders with the cause of each. Every tile opens the screen of the department it comes from. On a TV (`?tv=1`) the type is large and the page reloads by itself;
// on a phone the tiles stack in one column. The light is also written as a word, never colour alone.
import * as React from "react";
import { Link, useSearchParams } from "react-router-dom";
import { controlTower } from "../api.js";
import { useLive } from "../live/useLive.ts";
import { Badge, Button, Card, CardTitle, Page, Sheet, SheetClose, SheetContent, cn } from "../ui/index.ts";

const LIGHT_WORD: Record<string, string> = { green: "Green", amber: "Amber", red: "Red" };
const LIGHT_BG: Record<string, string> = { green: "bg-ok", amber: "bg-warn", red: "bg-danger" };
const LIGHT_TEXT: Record<string, string> = { green: "text-ok", amber: "text-warn", red: "text-danger" };
const money = (n: number, currency: string) => `${currency ? `${currency} ` : ""}${Number(n ?? 0).toLocaleString(undefined, { maximumFractionDigits: 0 })}`;
const clock = (iso: string) => { try { return new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }); } catch { return ""; } };

function Headline({ title, value, why, to, tone, tv, id, children }: { title: string; value: React.ReactNode; why: string; to: string; tone?: "alert" | "good"; tv: boolean; id: string; children?: React.ReactNode }) {
  const inner = (
    <Card className={cn("flex h-full flex-col gap-1 transition-colors hover:border-accent", tv && "p-7")} data-headline={id}>
      <CardTitle className={tv ? "text-xl" : undefined}>{title}</CardTitle>
      <div className={cn("font-bold leading-tight tracking-tight", tv ? "text-6xl" : "text-4xl", tone === "alert" && "text-danger", tone === "good" && "text-ok")} data-value>{value}</div>
      <p className={cn("text-muted", tv ? "text-lg" : "text-sm")}>{why}</p>
      {children}
    </Card>
  );
  return to.startsWith("#") ? <a href={to} className="block no-underline">{inner}</a> : <Link to={to} className="block no-underline">{inner}</Link>;
}

function DepartmentTile({ d, tv }: { d: any; tv: boolean }) {
  const inner = (
    <Card className={cn("flex h-full flex-col gap-1 transition-colors hover:border-accent", tv && "p-6")} data-department={d.key} data-light={d.restricted ? "none" : d.light}>
      <div className="flex items-center justify-between gap-2">
        <CardTitle className={tv ? "text-xl" : undefined}>{d.label}</CardTitle>
        {d.restricted ? null : (
          <span className={cn("inline-flex items-center gap-1.5 text-sm font-semibold", LIGHT_TEXT[d.light])} data-light-word>
            <span className={cn("inline-block h-3 w-3 rounded-full", LIGHT_BG[d.light])} aria-hidden />{LIGHT_WORD[d.light]}
          </span>
        )}
      </div>
      {d.restricted ? <p className="text-muted">Not shared with you.</p> : (
        <>
          <div className={cn("font-bold leading-tight", tv ? "text-5xl" : "text-3xl")} data-value>{d.value} <span className={cn("font-medium text-muted", tv ? "text-xl" : "text-base")}>{d.unit}</span></div>
          <p className={cn("text-muted", tv ? "text-base" : "text-sm")}>{d.why}</p>
        </>
      )}
    </Card>
  );
  return d.restricted ? inner : <Link to={d.route} className="block no-underline" data-open={d.route}>{inner}</Link>;
}

function LateOrderSheet({ order, onClose }: { order: any | null; onClose: () => void }) {
  return (
    <Sheet open={Boolean(order)} onOpenChange={(open) => { if (!open) onClose(); }}>
      {order ? (
        <SheetContent title={`Order ${order.number}${order.customer ? ` for ${order.customer}` : ""}`} data-late-detail={order.key}>
          <p className="mb-2 flex flex-wrap items-center gap-2">
            <Badge tone={order.state === "late" ? "alert" : "attention"}>{order.state_label}</Badge>
            {order.days_late ? <span className="font-semibold">{order.days_late} day{order.days_late === 1 ? "" : "s"} late</span> : null}
            {order.due ? <span className="text-muted">due {order.due}</span> : null}
            {order.item ? <span className="text-muted">· {order.item}</span> : null}
          </p>
          <h4 className="mt-3 text-sm font-semibold text-muted">Why</h4>
          <ol className="ml-5 list-decimal" data-causes>
            {(order.causes ?? []).map((c: any, i: number) => (
              <li key={i} className="py-0.5">{c.text} {c.route ? <Link to={c.route} className="text-accent">Open</Link> : null}</li>
            ))}
          </ol>
          {(order.work_orders ?? []).length ? (
            <>
              <h4 className="mt-3 text-sm font-semibold text-muted">Work orders</h4>
              <ul className="ml-5 list-disc">{order.work_orders.map((w: any) => <li key={w.number}>{w.number} · {String(w.status).toLowerCase().replace("_", " ")}{w.due ? ` · due ${w.due}` : ""}</li>)}</ul>
            </>
          ) : null}
          <div className="mt-4 flex flex-wrap gap-2">
            {/* D19: the order's road, from quote to shipment, with what is stuck */}
            <Button asChild type="button" data-order-road-link><Link to={`/orders/${encodeURIComponent(order.number)}`}>See its road</Link></Button>
            {order.fix_preview_id ? <Link to={`/planning/previews?open=${order.fix_preview_id}`} className="text-accent" data-fix>See the fix the plan worked out</Link> : null}
            {order.alert_id ? <Link to="/planning/alerts" className="text-accent">Open the alert</Link> : null}
            <SheetClose asChild><Button variant="secondary" type="button">Close</Button></SheetClose>
          </div>
        </SheetContent>
      ) : null}
    </Sheet>
  );
}

export function ControlTower({ features }: { features?: Record<string, boolean> | null } = {}) {
  const [params] = useSearchParams();
  const tv = params.get("tv") === "1";
  const [data, setData] = React.useState<any>(null);
  const [error, setError] = React.useState("");
  const [open, setOpen] = React.useState<any | null>(null);
  const load = React.useCallback(async () => {
    try { setData(await controlTower.get()); setError(""); } catch (e: any) { setError(e?.message || "The control tower could not be loaded."); }
  }, []);
  React.useEffect(() => { void load(); }, [load]);
  // reload when the plan, supply or floor change, and on a timer on a TV (a wall screen nobody touches)
  useLive("*", () => { void load(); });
  React.useEffect(() => { if (!tv) return; const t = setInterval(() => void load(), 60000); return () => clearInterval(t); }, [tv, load]);

  if (error && !data) return <Page title="Control tower"><p role="alert" className="text-danger">{error}</p></Page>;
  if (!data) return <Page title="Control tower"><p className="text-muted">Loading…</p></Page>;
  const h = data.headline;
  // a department of a module the customer does not use is not shown (the same rule as the cards of a home screen)
  const departments = (data.departments as any[]).filter((d) => !(d.feature && features && features[d.feature] === false));
  const late = data.late_orders?.items ?? [];
  return (
    <Page
      title="Control tower"
      className={tv ? "max-w-none gap-7 p-8" : undefined}
      actions={<>
        <span className="text-sm text-muted" data-as-of>Updated {clock(data.as_of)}</span>
        <Button variant="secondary" type="button" onClick={() => void load()}>Refresh</Button>
        <Link to={tv ? "/control-tower" : "/control-tower?tv=1"} className="text-accent">{tv ? "Normal view" : "TV view"}</Link>
        <Link to="/control-tower/engineering" className="text-accent">Engineering</Link>
      </>}
    >
      <section aria-label="How the company is doing" className={cn("grid gap-3", tv ? "grid-cols-5" : "grid-cols-1 sm:grid-cols-2 xl:grid-cols-5")}>
        <Headline id="on_time" tv={tv} title="On-time delivery" to={h.on_time_delivery.route} value={h.on_time_delivery.value === null ? "–" : `${h.on_time_delivery.value}%`} why={h.on_time_delivery.why}
          tone={h.on_time_delivery.value === null ? undefined : h.on_time_delivery.value >= 90 ? "good" : "alert"} />
        <Headline id="late_orders" tv={tv} title="Late orders" to="#late" value={h.late_orders.value} why={h.late_orders.why} tone={h.late_orders.value ? "alert" : "good"} />
        <Headline id="bottleneck" tv={tv} title="Bottleneck work centre" to="/planning/workbench" value={h.bottleneck ? h.bottleneck.name : "–"} why={h.bottleneck ? h.bottleneck.why : "No work centre has working time in the next days."} tone={h.bottleneck?.overloaded ? "alert" : undefined} />
        <Headline id="stock_value" tv={tv} title="Stock value" to={h.stock_value.route} value={money(h.stock_value.value, h.stock_value.currency)} why={h.stock_value.why} />
        <Headline id="open_alerts" tv={tv} title="Open alerts" to={h.open_alerts.route} value={h.open_alerts.value} why={h.open_alerts.why} tone={h.open_alerts.critical ? "alert" : undefined} />
      </section>

      <section aria-label="Departments">
        <h2 className={cn("mb-2 font-semibold", tv ? "text-2xl" : "text-lg")}>Departments</h2>
        <div className={cn("grid gap-3", tv ? "grid-cols-4" : "grid-cols-1 sm:grid-cols-2 lg:grid-cols-4")} data-departments>
          {departments.map((d) => <DepartmentTile key={d.key} d={d} tv={tv} />)}
        </div>
      </section>

      <section id="late" aria-label="Late orders">
        <h2 className={cn("mb-2 font-semibold", tv ? "text-2xl" : "text-lg")}>Late orders</h2>
        {late.length === 0 ? <p className="text-muted" data-no-late>No order is late or forecast to be late.</p> : (
          <ul className="flex flex-col gap-2" data-late-list>
            {late.map((o: any) => (
              <li key={o.key}>
                <button type="button" onClick={() => setOpen(o)} className={cn("flex w-full flex-wrap items-center gap-x-4 gap-y-1 rounded-ui border border-border bg-surface p-3 text-left hover:border-accent", tv && "p-5 text-xl")} data-late-order={o.number}>
                  <Badge tone={o.state === "late" ? "alert" : "attention"}>{o.state_label}</Badge>
                  <span className="font-semibold">{o.number}</span>
                  <span className="text-muted">{o.customer}</span>
                  {o.days_late ? <span className="font-semibold text-danger">{o.days_late} day{o.days_late === 1 ? "" : "s"} late</span> : null}
                  <span className="min-w-0 flex-1 truncate text-muted">{o.causes?.[0]?.text}</span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>
      <LateOrderSheet order={open} onClose={() => setOpen(null)} />
    </Page>
  );
}

export default ControlTower;
