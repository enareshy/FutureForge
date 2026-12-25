import React, { useCallback, useEffect, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { procurement } from "../api.js";
import { Banner, Page, useNotice } from "../ui/index.ts";
import VendorList, { VIEWS } from "../procurement/vendors/VendorList.jsx";
import VendorRecord from "../procurement/vendors/VendorRecord.jsx";

// Vendors, on the same list / record templates as purchase orders. The address says which shows:
//   ?view=SUSPENDED      the list, on a view
//   ?vendor=CASTWELL     one vendor
export default function ProcurementVendorsPage() {
  const [params, setParams] = useSearchParams();
  const { notice, show, clear } = useNotice();
  const [vendors, setVendors] = useState([]);
  const [categories, setCategories] = useState([]);
  const [terms, setTerms] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const [v, c, t] = await Promise.all([procurement.vendors(), procurement.categories(), procurement.paymentTerms()]);
      setVendors(v.items || []);
      setCategories(c.items || []);
      setTerms(t.items || []);
    } catch (err) {
      setError(err);
    } finally {
      setLoading(false);
    }
  }, []);
  useEffect(() => { load(); }, [load]);

  const view = VIEWS.some((v) => v.key === params.get("view")) ? params.get("view") : "all";
  const vendor = params.get("vendor");
  const go = useCallback((next = {}) => {
    const p = new URLSearchParams();
    if (view !== "all") p.set("view", view);
    Object.entries(next).forEach(([k, v]) => (v ? p.set(k, v) : p.delete(k)));
    setParams(p);
  }, [view, setParams]);

  const create = async (body) => {
    const made = await procurement.createVendor(body);
    await load();
    show(`Vendor added: ${made.code}`);
    go({ vendor: made.code });
    return made;
  };

  return (
    <Page>
      {notice ? <Banner tone="good" onClose={clear}>{notice}</Banner> : null}
      {vendor ? (
        <VendorRecord key={vendor} code={vendor} categories={categories} terms={terms} onBack={() => go({})} onChanged={load} notify={show} />
      ) : (
        <VendorList vendors={vendors} loading={loading} error={error} onRetry={load} view={view} onView={(v) => go({ view: v === "all" ? null : v })} onOpen={(code) => go({ vendor: code })} onCreate={create} />
      )}
    </Page>
  );
}
