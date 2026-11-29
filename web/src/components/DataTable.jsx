import React, { useEffect, useId, useMemo, useRef, useState } from "react";
import ErrorNotice from "./ErrorNotice.jsx";

// Shared data table.
//
// Every capability is opt-in: a table that passes only `columns` and `rows` is a plain,
// accessible table. The table renders what it is given. It never decides who may see a
// row, a field or an action: callers pass only the columns and actions the user is
// entitled to (the server remains the authority), and the table never adds data.
//
// Columns   { key, header, width, align: "left"|"center"|"right", render(row), mono,
//             sortable, sortKey, sortValue(row), cellLabel }
// Sorting   controlled: pass `sort={{ key, order }}` and `onSortChange` (server-side);
//           otherwise sortable columns sort the rows client-side.
// Paging    `pagination` for server-side pages, `clientPagination` to page the rows given.
// Search    `clientSearch` filters the given rows; for server-side search put your own
//           controls in `toolbar`.
// Selection `selectable` (+ `selectedKeys`/`onSelectionChange`, or uncontrolled).
// Actions   `rowActions(row)` returns [{ id, label, onSelect, hidden, disabled,
//           disabledReason, danger }]; a few show inline, more go in a menu.
// States    `loading`, `error` (+ `onRetry`), and distinct empty / filtered-empty text.

const ORDERS = { asc: "ascending", desc: "descending" };

function compare(a, b) {
  const aEmpty = a === null || a === undefined || a === "";
  const bEmpty = b === null || b === undefined || b === "";
  if (aEmpty || bEmpty) return aEmpty === bEmpty ? 0 : aEmpty ? 1 : -1; // empty values last
  if (typeof a === "number" && typeof b === "number") return a - b;
  return String(a).localeCompare(String(b), undefined, { numeric: true, sensitivity: "base" });
}

function sortRows(rows, columns, sort) {
  const column = columns.find((c) => (c.sortKey || c.key) === sort?.key);
  if (!column) return rows;
  const value = column.sortValue || ((row) => row[column.key]);
  const direction = sort.order === "desc" ? -1 : 1;
  return rows
    .map((row, index) => ({ row, index }))
    .sort((x, y) => {
      const result = compare(value(x.row), value(y.row));
      // Empty values stay last in either direction.
      const xe = value(x.row) === null || value(x.row) === undefined || value(x.row) === "";
      const ye = value(y.row) === null || value(y.row) === undefined || value(y.row) === "";
      if (xe || ye) return result || x.index - y.index;
      return result * direction || x.index - y.index;
    })
    .map((entry) => entry.row);
}

function matchesQuery(row, query, fields) {
  const text = fields
    ? typeof fields === "function"
      ? fields(row)
      : fields.map((f) => row[f]).join(" ")
    : Object.values(row).filter((v) => typeof v === "string" || typeof v === "number").join(" ");
  return String(text).toLowerCase().includes(query.toLowerCase());
}

function ActionMenu({ actions, row, label, menuLabel }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const buttonRef = useRef(null);
  const menuRef = useRef(null);

  useEffect(() => {
    if (!open) return undefined;
    menuRef.current?.querySelector("button:not([disabled])")?.focus();
    const away = (e) => {
      if (!menuRef.current?.contains(e.target) && !buttonRef.current?.contains(e.target)) setOpen(false);
    };
    document.addEventListener("mousedown", away);
    return () => document.removeEventListener("mousedown", away);
  }, [open]);

  function onKeyDown(e) {
    const items = [...menuRef.current.querySelectorAll('[role="menuitem"]:not([disabled])')];
    const index = items.indexOf(document.activeElement);
    if (e.key === "Escape") {
      e.stopPropagation();
      setOpen(false);
      buttonRef.current?.focus();
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      items[(index + 1) % items.length]?.focus();
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      items[(index - 1 + items.length) % items.length]?.focus();
    } else if (e.key === "Home") {
      e.preventDefault();
      items[0]?.focus();
    } else if (e.key === "End") {
      e.preventDefault();
      items[items.length - 1]?.focus();
    } else if (e.key === "Tab") {
      setOpen(false);
    }
  }

  return (
    <span className="dt-menu">
      <button
        ref={buttonRef}
        type="button"
        className="btn ghost"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        aria-label={menuLabel}
        onClick={() => setOpen((v) => !v)}
      >
        ⋯
      </button>
      {open ? (
        <div id={id} ref={menuRef} role="menu" aria-label={menuLabel} className="dt-menu-list" onKeyDown={onKeyDown}>
          {actions.map((a) => (
            <button
              key={a.id}
              type="button"
              role="menuitem"
              className={a.danger ? "dt-danger" : undefined}
              disabled={a.disabled}
              title={a.disabled ? a.disabledReason : undefined}
              onClick={() => {
                setOpen(false);
                buttonRef.current?.focus();
                a.onSelect(row);
              }}
            >
              {a.label}
            </button>
          ))}
        </div>
      ) : null}
    </span>
  );
}

function RowActions({ actions, row, label, maxInline }) {
  const visible = actions.filter((a) => !a.hidden);
  if (!visible.length) return null;
  if (visible.length <= maxInline) {
    return (
      <span className="dt-actions">
        {visible.map((a) => (
          <button
            key={a.id}
            type="button"
            className={`btn ghost${a.danger ? " dt-danger" : ""}`}
            disabled={a.disabled}
            title={a.disabled ? a.disabledReason : undefined}
            aria-label={label ? `${a.label} ${label}` : undefined}
            onClick={() => a.onSelect(row)}
          >
            {a.label}
          </button>
        ))}
      </span>
    );
  }
  return <ActionMenu actions={visible} row={row} label={label} menuLabel={label ? `Actions for ${label}` : "Row actions"} />;
}

export default function DataTable({
  label,
  columns,
  rows = [],
  rowKey = (row) => row.id,
  noun = "records",
  loading = false,
  error = null,
  onRetry,
  emptyMessage,
  emptyFilteredMessage,
  isFiltered = false,
  emptyAction = null,
  toolbar = null,
  clientSearch = null,
  sort,
  onSortChange,
  defaultSort = null,
  pagination = null,
  clientPagination = null,
  selectable = false,
  selectedKeys,
  defaultSelectedKeys = [],
  onSelectionChange,
  rowSelectionLabel,
  bulkActions = null,
  rowActions = null,
  rowLabel,
  actionsHeader = "Actions",
  maxInlineActions = 3,
  className = "",
}) {
  const captionId = useId();
  const searchId = useId();

  // ── search (client-side) ──────────────────────────────────────────────────────
  const [query, setQuery] = useState("");
  const searched = useMemo(
    () => (clientSearch && query.trim() ? rows.filter((r) => matchesQuery(r, query.trim(), clientSearch.fields)) : rows),
    [rows, clientSearch, query]
  );

  // ── sorting ───────────────────────────────────────────────────────────────────
  const [localSort, setLocalSort] = useState(defaultSort);
  const controlledSort = typeof onSortChange === "function";
  const activeSort = controlledSort ? sort : localSort;
  const sorted = useMemo(() => (controlledSort ? searched : sortRows(searched, columns, activeSort)), [searched, columns, activeSort, controlledSort]);

  function toggleSort(column) {
    const key = column.sortKey || column.key;
    const next = activeSort?.key === key && activeSort.order === "asc" ? { key, order: "desc" } : { key, order: "asc" };
    if (controlledSort) onSortChange(next);
    else setLocalSort(next);
    setClientPage(1);
  }

  // ── client-side pagination ────────────────────────────────────────────────────
  const [clientPage, setClientPage] = useState(1);
  const [clientSize, setClientSize] = useState(clientPagination?.pageSize || 25);
  const clientPages = Math.max(1, Math.ceil(sorted.length / clientSize));
  const safeClientPage = Math.min(clientPage, clientPages);
  const visibleRows = clientPagination ? sorted.slice((safeClientPage - 1) * clientSize, safeClientPage * clientSize) : sorted;

  // ── selection ─────────────────────────────────────────────────────────────────
  const [localSelected, setLocalSelected] = useState(() => new Set(defaultSelectedKeys));
  const selected = selectedKeys ? new Set(selectedKeys) : localSelected;
  function setSelection(next) {
    if (!selectedKeys) setLocalSelected(next);
    onSelectionChange?.([...next]);
  }
  const keysOnPage = visibleRows.map((r) => rowKey(r));
  const selectedOnPage = keysOnPage.filter((k) => selected.has(k));
  const allOnPage = keysOnPage.length > 0 && selectedOnPage.length === keysOnPage.length;
  const headerCheckbox = useRef(null);
  useEffect(() => {
    if (headerCheckbox.current) headerCheckbox.current.indeterminate = selectedOnPage.length > 0 && !allOnPage;
  });
  function toggleAll() {
    const next = new Set(selected);
    if (allOnPage) keysOnPage.forEach((k) => next.delete(k));
    else keysOnPage.forEach((k) => next.add(k));
    setSelection(next);
  }
  function toggleRow(key) {
    const next = new Set(selected);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    setSelection(next);
  }

  // ── layout ────────────────────────────────────────────────────────────────────
  const hasActions = typeof rowActions === "function";
  const columnCount = columns.length + (selectable ? 1 : 0) + (hasActions ? 1 : 0);
  const showRows = visibleRows.length > 0;
  const stale = loading && showRows; // reloading: keep what is shown, mark it busy
  const initialLoading = loading && !showRows;
  const showEmpty = !loading && !error && !showRows;
  const emptyText = isFiltered || query.trim()
    ? emptyFilteredMessage || `No ${noun} match the current filters.`
    : emptyMessage || `No ${noun} yet.`;

  const total = pagination ? pagination.total ?? 0 : sorted.length;
  const pageSize = pagination ? pagination.pageSize : clientSize;
  const page = pagination ? pagination.page : safeClientPage;
  const pages = Math.max(1, Math.ceil(total / (pageSize || 1)));
  const from = total === 0 ? 0 : (page - 1) * pageSize + 1;
  const to = pagination ? Math.min(total, from + visibleRows.length - 1) : Math.min(total, page * pageSize);
  const pagerOn = Boolean(pagination || clientPagination);
  const goTo = (p) => (pagination ? pagination.onPageChange(p) : setClientPage(p));
  const sizeOptions = (pagination ? pagination.pageSizeOptions : clientPagination?.pageSizeOptions) || [];
  const onSize = (size) => {
    if (pagination) pagination.onPageSizeChange?.(size);
    else {
      setClientSize(size);
      setClientPage(1);
    }
  };

  const announcement = loading ? `Loading ${noun}` : error ? "" : `${total} ${noun}${isFiltered || query.trim() ? " match" : ""}`;

  return (
    <div className={`dt ${className}`.trim()}>
      {toolbar || clientSearch ? (
        <div className="dt-toolbar">
          {clientSearch ? (
            <label className="field dt-search" htmlFor={searchId}>
              <span>{clientSearch.label || "Search"}</span>
              <input
                id={searchId}
                type="search"
                value={query}
                placeholder={clientSearch.placeholder}
                onChange={(e) => {
                  setQuery(e.target.value);
                  setClientPage(1);
                }}
              />
            </label>
          ) : null}
          {toolbar}
        </div>
      ) : null}

      {selectable && selected.size > 0 ? (
        <div className="dt-selection" role="status">
          <strong>{selected.size} selected</strong>
          {bulkActions ? bulkActions([...selected]) : null}
          <button type="button" className="btn ghost" onClick={() => setSelection(new Set())}>
            Clear selection
          </button>
        </div>
      ) : null}

      {error ? <ErrorNotice error={error} onRetry={onRetry} /> : null}

      <div className="dt-scroll">
        <table className="dt-table" aria-labelledby={captionId} aria-busy={loading || undefined}>
          <caption id={captionId} className="sr-only">
            {label}
          </caption>
          <thead>
            <tr>
              {selectable ? (
                <th scope="col" className="dt-select">
                  <input
                    ref={headerCheckbox}
                    type="checkbox"
                    aria-label={`Select all ${noun} on this page`}
                    checked={allOnPage}
                    disabled={!showRows}
                    onChange={toggleAll}
                  />
                </th>
              ) : null}
              {columns.map((column) => {
                const key = column.sortKey || column.key;
                const isActive = activeSort?.key === key;
                const ariaSort = column.sortable ? (isActive ? ORDERS[activeSort.order] : "none") : undefined;
                return (
                  <th
                    key={column.key}
                    scope="col"
                    aria-sort={ariaSort}
                    style={{ width: column.width, textAlign: column.align }}
                  >
                    {column.sortable ? (
                      <button
                        type="button"
                        className="dt-sort"
                        onClick={() => toggleSort(column)}
                        aria-label={`Sort by ${column.header}${isActive ? `, currently ${ORDERS[activeSort.order]}` : ""}`}
                      >
                        {column.header}
                        <span className="dt-arrow" aria-hidden="true">
                          {isActive ? (activeSort.order === "asc" ? "▲" : "▼") : "↕"}
                        </span>
                      </button>
                    ) : (
                      column.header
                    )}
                  </th>
                );
              })}
              {hasActions ? (
                <th scope="col" className="dt-actions-head">
                  <span className="sr-only">{actionsHeader}</span>
                </th>
              ) : null}
            </tr>
          </thead>
          <tbody className={stale ? "dt-stale" : undefined}>
            {initialLoading ? (
              <tr>
                <td colSpan={columnCount} className="dt-message">
                  Loading {noun}…
                </td>
              </tr>
            ) : null}
            {showEmpty ? (
              <tr>
                <td colSpan={columnCount} className="dt-message">
                  <span>{emptyText}</span> {emptyAction}
                </td>
              </tr>
            ) : null}
            {!initialLoading && error && !showRows ? (
              <tr>
                <td colSpan={columnCount} className="dt-message">
                  Could not load {noun}.
                </td>
              </tr>
            ) : null}
            {visibleRows.map((row) => {
              const key = rowKey(row);
              const name = rowLabel ? rowLabel(row) : undefined;
              const isSelected = selected.has(key);
              return (
                <tr key={key} aria-selected={selectable ? isSelected : undefined} className={isSelected ? "dt-row-selected" : undefined}>
                  {selectable ? (
                    <td className="dt-select" data-label="Select">
                      <input
                        type="checkbox"
                        aria-label={rowSelectionLabel ? rowSelectionLabel(row) : name ? `Select ${name}` : "Select row"}
                        checked={isSelected}
                        onChange={() => toggleRow(key)}
                      />
                    </td>
                  ) : null}
                  {columns.map((column) => (
                    <td
                      key={column.key}
                      data-label={column.cellLabel || column.header}
                      className={column.mono ? "mono" : undefined}
                      style={{ textAlign: column.align }}
                    >
                      {column.render ? column.render(row) : row[column.key] === null || row[column.key] === undefined || row[column.key] === "" ? "—" : row[column.key]}
                    </td>
                  ))}
                  {hasActions ? (
                    <td className="dt-actions-cell" data-label={actionsHeader}>
                      <RowActions actions={rowActions(row) || []} row={row} label={name} maxInline={maxInlineActions} />
                    </td>
                  ) : null}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      <div className="sr-only" role="status" aria-live="polite">
        {announcement}
      </div>

      {pagerOn && total > 0 ? (
        <nav className="dt-pager" aria-label={`${label} pagination`}>
          <span className="muted">
            Showing {from}–{to} of {total} {noun}
          </span>
          <span className="dt-pager-controls">
            {sizeOptions.length > 1 ? (
              <label className="dt-size">
                <span>Rows per page</span>
                <select value={pageSize} onChange={(e) => onSize(Number(e.target.value))}>
                  {sizeOptions.map((s) => (
                    <option key={s} value={s}>{s}</option>
                  ))}
                </select>
              </label>
            ) : null}
            <button type="button" className="btn ghost" disabled={page <= 1 || loading} onClick={() => goTo(page - 1)}>
              Previous
            </button>
            <span aria-live="polite">Page {page} of {pages}</span>
            <button type="button" className="btn ghost" disabled={page >= pages || loading} onClick={() => goTo(page + 1)}>
              Next
            </button>
          </span>
        </nav>
      ) : null}
    </div>
  );
}
