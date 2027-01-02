import { makeRun, get, post, put, patch, rawPost, must, needs, err, items, sleep, today, call } from "./lib.mjs";
const { step, save, state: S } = makeRun("S7");
const T = "TST-NK3", P = "/api/v1/procurement", AD = "sample.admin", BUY = "sample.buyer", APR = "sample.purchasing-approver", FIN = "sample.finance";
await step(1, async () => {
  const c = await post(AD, `${P}/categories`, { code: "TSTNK3-SPARES", name: `${T} spares` });
  const t = await post(AD, `${P}/payment-terms`, { code: "NET45", name: "Net 45", days: 45 });
  const tp = items((await get(AD, `${P}/tax-profiles`)).body)[0] ?? (await post(AD, `${P}/tax-profiles`, { code: "TSTNK3", name: `${T} tax` })).body;
  const tc = tp?.id ? await post(AD, `${P}/tax-profiles/${tp.id}/codes`, { code: "TST5", name: "TST 5%", rate_percent: 5, rate: 5 }) : { status: 0 };
  const g = await get(AD, `${P}/setup`);
  must(c.ok && t.ok, `category ${err(c)}; terms ${err(t)}`);
  S.cat = c.body; S.terms = t.body;
  return `category, terms Net 45, tax code ${tc.status}; setup guide ${g.status}`;
});
await step(2, async () => {
  const a = await post(AD, `${P}/approval-rules/test`, { record_kind: "purchase_order", total_minor: 1200000 }), b = await post(AD, `${P}/approval-rules/test`, { record_kind: "purchase_order", total_minor: 50000 });
  must(a.ok && b.ok, `${err(a)} ${err(b)}`);
  const names = (x) => (x.body.used ?? x.body.matching ?? []).map((r) => r.name).join(" + ") || "none";
  return `12,000 -> ${names(a)}; 500 -> ${names(b)}`;
});
await step(3, async () => {
  const r = await post(BUY, `${P}/vendors`, { code: "TSTNK3BRG", name: `${T} Bearings`, contact: "sales@tst.example" }); must(r.ok, err(r));
  const p = await patch(BUY, `${P}/vendors/TSTNK3BRG/profile`, { category_id: S.cat?.id, payment_terms_id: S.terms?.id });
  return `vendor ${r.body.code} ${r.body.status}; category and terms on its page: ${p.status}`;
});
await step(4, async () => {
  const r = await post(BUY, `${P}/vendors/TSTNK3BRG/documents`, { kind: "ISO_9001", doc_type: "ISO certificate", title: "ISO 9001 certificate", name: "ISO certificate", expires_on: today(10), file_reference: "files/iso.pdf" });
  must(r.ok, err(r));
  const list = items((await get(BUY, `${P}/vendors/TSTNK3BRG/documents`)).body);
  return `document listed, expires ${list[0]?.expires_on}; expiring soon: ${list[0]?.expiring ?? list[0]?.expiring_soon ?? JSON.stringify(list[0]).includes("expir")}`;
});
await step(5, async () => {
  // qualifying is the purchasing approver's decision (vendor approval right); the buyer keeps the approved items
  const q = await post(APR, `${P}/vendors/TSTNK3BRG/status`, { status: "QUALIFIED", reason: "audited" });
  const a = await post(BUY, `${P}/vendors/TSTNK3BRG/approved`, { item: "BRG-6308", status: "APPROVED" });
  return [q.ok && a.ok ? "Pass" : "Fail", `qualify ${q.ok ? q.body.status : err(q)}; BRG-6308 approved ${a.ok ? "yes" : err(a)}`];
});
await step(6, async () => {
  const d = await post(APR, `${P}/vendors/TSTNK3BRG/status`, { status: "DISQUALIFIED", reason: `${T} test` });
  const o = await post(BUY, `${P}/orders`, { vendor: "TSTNK3BRG", lines: [{ item: "BRG-6308", quantity: 1, unit_price: 165 }] });
  const c0 = await post(APR, `${P}/vendors/TSTNK3BRG/status`, { status: "CANDIDATE", reason: "reinstated" }); // a disqualified vendor goes back to candidate first
  const r = c0.ok ? await post(APR, `${P}/vendors/TSTNK3BRG/status`, { status: "QUALIFIED", reason: "reinstated" }) : c0;
  const o2 = await post(BUY, `${P}/orders`, { vendor: "TSTNK3BRG", lines: [{ item: "BRG-6308", quantity: 1, unit_price: 165 }] });
  return [d.ok && !o.ok && r.ok && o2.ok ? "Pass" : "Fail", `disqualify ${d.status}; order while disqualified ${o.status}${o.ok ? "" : ` "${o.body.error}"`}; reinstate ${r.status}; order after ${o2.status}`];
});
await step(7, async () => {
  const inv = await post(BUY, `${P}/portal/vendors/TSTNK3BRG/users`, { email: "rep@tst.example", display_name: "TST-NK3 Rep" });
  const mail = await get(BUY, `${P}/portal/mail`);
  const lists = []; for (const x of ["portal/requests", "portal/vendors/TSTNK3BRG/files"]) lists.push(`${x.split("/").pop()} ${(await get(BUY, `${P}/${x}`)).status}`);
  const logged = JSON.stringify(mail.body).includes("rep@tst.example");
  // with no mail set up (the demo) the invite says why it was not sent and still gives the buyer the link to pass on
  const explained = inv.ok && inv.body.mail?.sent === false && inv.body.invite_path;
  return [inv.ok && (logged || explained) ? "Pass" : "Fail", `invite ${inv.ok ? "made" : err(inv)}; mail ${logged ? "in the mail log" : `not sent: ${inv.body?.mail?.reason ?? "?"} (link given: ${Boolean(inv.body?.invite_path)})`}; ${lists.join(", ")}`];
});
await step(8, async () => {
  const e = await post(BUY, `${P}/sourcing`, { title: `${T} bearings RFP`, scope: "Supply 100 BRG-6308 bearings, delivered to stores within 4 weeks", lines: [{ item: "BRG-6308", quantity: 100 }] }); must(e.ok, `event: ${err(e)}`); S.ev = e.body;
  const due = await patch(BUY, `${P}/sourcing/${e.body.number}`, { bids_due: new Date(Date.now() + 7 * 86400000).toISOString() }); must(due.ok, `bids due: ${err(due)}`); // set on the event, not when it is made
  for (const v of ["SEALTEC", "TSTNK3BRG"]) { const b = await post(BUY, `${P}/sourcing/${e.body.number}/bidders`, { vendor: v }); must(b.ok, `bidder ${v}: ${err(b)}`); }
  const i = await post(BUY, `${P}/sourcing/${e.body.number}/issue`, {}); must(i.ok, `issue: ${err(i)}`);
  return `${e.body.number} issued to SealTec and TST-NK3 Bearings`;
});
await step(9, async () => {
  needs(S.ev, "no event");
  for (const [v, p] of [["SEALTEC", 180], ["TSTNK3BRG", 165]]) { const b = await post(BUY, `${P}/sourcing/${S.ev.number}/bids`, { vendor: v, lines: [{ item: "BRG-6308", unit_price: p, quantity: 100 }] }); must(b.ok, `bid ${v}: ${err(b)}`); }
  const c = await post(BUY, `${P}/sourcing/${S.ev.number}/close-bidding`, {}); must(c.ok, `close: ${err(c)}`);
  // each bid is reviewed: technically acceptable, then commercially
  for (const v of ["SEALTEC", "TSTNK3BRG"]) {
    const t = await post(BUY, `${P}/sourcing/${S.ev.number}/technical-review`, { vendor: v, acceptable: true, score: 8, note: "meets the drawing" }); must(t.ok, `technical ${v}: ${err(t)}`);
    const c = await post(BUY, `${P}/sourcing/${S.ev.number}/commercial-review`, { vendor: v, note: "terms ok" }); must(c.ok, `commercial ${v}: ${err(c)}`);
  }
  const r = await post(BUY, `${P}/sourcing/${S.ev.number}/recommend`, { vendor: "TSTNK3BRG", reason: "lowest total", recommendation: "TST-NK3 Bearings: lowest total at 165 a piece" }); must(r.ok, `recommend: ${err(r)}`);
  return `bids 180 / 165 compared; TST-NK3 Bearings recommended`;
});
await step(10, async () => {
  needs(S.ev, "no event");
  const a = await post(APR, `${P}/sourcing/${S.ev.number}/approve`, { notes: "ok" }); must(a.ok, `approve: ${err(a)}`);
  const aw = await post(BUY, `${P}/sourcing/${S.ev.number}/award`, {}); return [aw.ok ? "Pass" : "Fail", `award approved; award made: ${aw.ok ? aw.body.agreement ?? "yes" : err(aw)}`];
});
await step(11, async () => {
  const c = await post(BUY, `${P}/contracts`, { vendor: "STEELCO", title: `${T} BAR-EN8`, currency: "USD", valid_from: today(0), valid_to: today(365), lines: [{ item: "BAR-EN8", unit_price: 30, breaks: [{ from_quantity: 100, unit_price: 27 }, { from_quantity: 500, unit_price: 25 }] }] });
  must(c.ok, `contract: ${err(c)}`); S.ct = c.body;
  const ref = c.body.number;
  for (const s of ["send", "confirm"]) { const r = await post(BUY, `${P}/purchase-agreements/${ref}/${s}`, s === "confirm" ? { erp_reference: `${T}-BPA-1` } : {}); if (!r.ok) return ["Fail", `${s}: ${err(r)}`]; }
  return `contract ${ref} executed with breaks 100 and 500`;
});
await step(12, async () => {
  needs(S.ct, "no contract");
  const r = await get(BUY, `${P}/agreements/${S.ct.number}/price?item=BAR-EN8&quantity=300`); must(r.ok, err(r));
  return [Number(r.body.unit_price ?? r.body.price) === 27 ? "Pass" : "Fail", `300 pieces: ${r.body.unit_price ?? r.body.price} each`];
});
await step(13, async () => {
  const q = await post(BUY, `${P}/requisitions`, { title: `${T} bearings`, lines: [{ kind: "ITEM", item: "BRG-6308", quantity: 50, price: 165 }] }); must(q.ok, err(q)); S.r1 = q.body;
  const a = await post(BUY, `${P}/requisitions/${q.body.number}/attachments`, { name: "spec.pdf", file_reference: "files/spec.pdf" });
  const t = await post(BUY, `${P}/requisitions/${q.body.number}/template`, { name: `${T} bearings template` });
  const c = await post(BUY, `${P}/requisitions/${t.body?.number ?? q.body.number}/copy`, {});
  return [a.ok && t.ok && c.ok ? "Pass" : "Fail", `attachment ${a.status}, template ${t.status}, copy ${c.status}${c.ok ? ` -> ${c.body.number}` : ""}`];
});
await step(14, async () => {
  const mk = async (item, qn) => { const r = await post(BUY, `${P}/requisitions`, { title: `${T} ${item}`, lines: [{ kind: "ITEM", item, quantity: qn, price: 10 }] }); const s = await post(BUY, `${P}/requisitions/${r.body.number}/steps/submit`, {}); return s.body; };
  S.a = await mk("BRG-6308", 10); S.b = await mk("GASKET", 20);
  return `${S.a.number} ${S.a.status}, ${S.b.number} ${S.b.status}`;
});
await step(15, async () => {
  const r = await post(APR, `${P}/requisitions/${S.a.number}/decide`, { decision: "reject", reason: `${T} not needed` });
  const t = await post(APR, `${P}/requisitions/${S.b.number}/decide`, { decision: "return", reason: "split by month" });
  must(r.ok && t.ok, `${err(r)} / ${err(t)}`);
  return `${S.a.number} ${r.body.status}; ${S.b.number} ${t.body.status}`;
});
await step(16, async () => {
  const head = items((await get(AD, "/api/users?q=sample.planning-head")).body)[0];
  const d = await post(APR, `${P}/delegations`, { delegate_user_id: head.id, to_user_id: head.id, starts_on: today(0), ends_on: today(1), valid_from: today(0), valid_to: today(1) });
  must(d.ok, `delegation: ${err(d)}`);
  const mk = await post(BUY, `${P}/requisitions`, { title: `${T} for the deputy`, lines: [{ kind: "ITEM", item: "GASKET", quantity: 5, price: 10 }] }); await post(BUY, `${P}/requisitions/${mk.body.number}/steps/submit`, {});
  const dec = await post("sample.planning-head", `${P}/requisitions/${mk.body.number}/decide`, { decision: "approve", reason: "as deputy" });
  return [dec.ok ? "Pass" : "Fail", `delegation made; the deputy decides ${dec.ok ? `(${dec.body.status})` : err(dec)}`];
});
await step(17, async () => {
  const o = await post(BUY, `${P}/orders`, { vendor: "SEALTEC", lines: [{ item: "SEAL-MECH", quantity: 100, unit_price: 200 }] }); must(o.ok, err(o)); S.big = o.body;
  const s = await post(BUY, `${P}/orders/${o.body.number}/steps/submit`, {}); const a = await post(BUY, `${P}/orders/${o.body.number}/decide`, { decision: "approve" });
  return [s.body.status === "IN_APPROVAL" && !a.ok ? "Pass" : "Fail", `${o.body.number} 20,000: ${s.body.status}; buyer approve ${a.status}`];
});
await step(18, async () => { const a = await post(APR, `${P}/orders/${S.big.number}/decide`, { decision: "approve", reason: "budget ok" }); must(a.ok, err(a)); return `approved (${a.body.status})`; });
await step(19, async () => {
  // something received and not yet invoiced: part of the approved SealTec order comes in
  if (S.big) { const sd = await post(BUY, `${P}/orders/${S.big.number}/steps/send`, {}); if (!sd.ok) return ["Fail", `send: ${err(sd)}`]; }
  if (S.big) { const rc = await post("sample.receiving", `${P}/orders/${S.big.number}/receipts`, { line: 1, quantity: 40, location: "STORES", lot_number: `${T}-SEAL-LOT-1` }); if (!rc.ok) return ["Fail", `receipt: ${err(rc)}`]; }
  // a delivery that waits for inspection is not received for invoicing until quality accepts it
  for (const i of items((await get("sample.quality-inspector", `${P}/inspections?status=PENDING`)).body).filter((x) => JSON.stringify(x).includes(S.big?.number ?? "-"))) await post("sample.quality-inspector", `${P}/inspections/${i.id}/lot-decision`, { decision: "ACCEPT", reason: "ok" });
  const r = await get(FIN, `${P}/invoices/received-not-invoiced`); must(r.ok, err(r)); S.rni = r.body.lines ?? items(r.body); return `${S.rni.length} received lines waiting, e.g. ${JSON.stringify(S.rni[0] ?? {}).slice(0, 100)}`; });
await step(20, async () => {
  const l = S.rni?.[0]; needs(l, "nothing received, not invoiced");
  const r = await post(FIN, `${P}/invoices`, { vendor: l.vendor, vendor_invoice_number: "INV-TST-NK3-002", invoice_date: today(0), lines: [{ order: l.order, line: l.line_no, quantity: Number(l.open) / 2, unit_price: l.unit_price_minor / 100 }] }); must(r.ok, err(r));
  const h = await post(FIN, `${P}/invoices/${r.body.number}/hand-off`, {});
  return [r.body.match_status === "MATCHED" && h.ok ? "Pass" : "Fail", `${r.body.number} ${r.body.match_status}; hand off ${h.ok ? h.body.status : err(h)}`];
});
await step(21, async () => {
  const l = S.rni?.[1] ?? S.rni?.[0]; needs(l, "nothing received");
  const r = await post(FIN, `${P}/invoices`, { vendor: l.vendor, vendor_invoice_number: "INV-TST-NK3-003", invoice_date: today(0), lines: [{ order: l.order, line: l.line_no, quantity: Number(l.open) / 2, unit_price: (l.unit_price_minor / 100) * 1.1 }] }); must(r.ok, err(r));
  const hold = await post(FIN, `${P}/invoices/${r.body.number}/hold`, { reason: `${T} price dispute` });
  const ho = await post(FIN, `${P}/invoices/${r.body.number}/hand-off`, {});
  // by design finance is told, not refused: the hand-off carries the hold and the match differences as warnings
  const warned = (ho.body.hand_off_warnings ?? []).join("; ");
  return [r.body.match_status === "MISMATCH" && hold.ok && /On hold/.test(warned) && /match found differences/.test(warned) ? "Pass" : "Fail", `${r.body.number} ${r.body.match_status}; hold ${hold.status}; handed off with warnings: ${warned}`];
});
await step(22, async () => {
  const out = []; for (const a of ["spend", "commitments", "cycle-times", "vendors"]) { const r = await get(BUY, `${P}/analytics/${a}`); out.push(`${a} ${r.status}`); }
  return out.join(", ");
});
save();
