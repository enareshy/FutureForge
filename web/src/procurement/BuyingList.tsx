// The buying list (D6): the requisitions the committed plan raised, by supplier and need date, each line with the customer order that needs it. One tap per supplier submits
// what is still a draft and approves what this person may approve; what they may not is listed with its reason, never forced.
import * as React from "react";
import { procurement } from "../api.js";
import { Badge, Button, Card, Page, cn, count, useLayout } from "../ui/index.ts";

export function BuyingList() {
  const layout = useLayout();
  const touch = layout !== "laptop";
  const [data, setData] = React.useState<any>(null);
  const [error, setError] = React.useState("");
  const [busy, setBusy] = React.useState<string | null>(null);
  const [result, setResult] = React.useState<Record<string, any>>({});

  const load = React.useCallback(async () => {
    try { setData(await procurement.planRequisitions()); setError(""); } catch (e: any) { setError(e?.message ?? "The buying list could not be loaded."); }
  }, []);
  React.useEffect(() => { void load(); }, [load]);

  const approve = async (vendor: string | null) => {
    setBusy(vendor ?? "none");
    try {
      const r = await procurement.approveSupplier(vendor);
      setResult((all) => ({ ...all, [vendor ?? "none"]: r }));
      await load();
    } catch (e: any) { setError(e?.message ?? "That could not be done."); } finally { setBusy(null); }
  };

  return (
    <Page title="Buying list">
      <p className="text-muted">What the plan needs bought, by supplier. Each line says which customer order needs it.</p>
      {error ? <p role="alert" className="text-danger">{error}</p> : null}
      {data && !data.suppliers.length ? <Card><p className="text-lg">Nothing is waiting to be bought. Commit a plan and its purchase needs appear here.</p></Card> : null}
      {(data?.suppliers ?? []).map((s: any) => {
        const key = s.vendor ?? "none";
        const r = result[key];
        return (
          <Card key={key} className="flex flex-col gap-3" data-supplier={key}>
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h2 className="text-xl font-semibold">{s.name}</h2>
                <p className="text-muted">{count(s.requisitions, "requisition")}{s.approvable < s.requisitions ? ` · ${s.approvable} you can approve` : ""}</p>
              </div>
              <Button size={touch ? "large" : "default"} disabled={busy !== null || !s.approvable} onClick={() => approve(s.vendor)} data-approve={key}>
                {busy === key ? "Working…" : `Approve all for ${s.name}`}
              </Button>
            </div>
            {s.needs.map((n: any) => (
              <div key={n.need_by} className="flex flex-col gap-2" data-need={n.need_by}>
                <div className="text-sm font-semibold text-muted">Needed by {n.need_by}</div>
                <ul className="flex flex-col gap-2">
                  {n.lines.map((l: any) => (
                    <li key={`${l.requisition}-${l.line_no}`} className={cn("rounded-ui border border-border p-3", touch && "p-4")}>
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-lg font-semibold">{l.quantity} {l.uom} · {l.item_name || l.item}</span>
                        <Badge tone="neutral">{l.requisition}</Badge>
                        <Badge tone={/APPROVED/i.test(l.status) ? "good" : "attention"}>{String(l.status).replace(/_/g, " ").toLowerCase()}</Badge>
                      </div>
                      <p className="text-muted" data-why>{l.why}</p>
                    </li>
                  ))}
                </ul>
              </div>
            ))}
            {r ? (
              <div role="status" className="rounded-ui bg-surface-2 p-3" data-result>
                <p className="font-semibold">{r.approved.length ? `${count(r.approved.length, "requisition")} approved.` : "Nothing could be approved."}{r.submitted.length ? ` ${r.submitted.length} sent for approval first.` : ""}</p>
                {r.skipped.length ? <ul className="mt-1 list-disc pl-5 text-sm text-muted">{r.skipped.map((x: any) => <li key={x.requisition}>{x.requisition}: {x.why}</li>)}</ul> : null}
              </div>
            ) : null}
          </Card>
        );
      })}
    </Page>
  );
}
export default BuyingList;
