// Autocomplete and suggestions. Combines recent user queries, indexed titles,
// tags and object type names so the UI can assist as the user types.
import { queryAll } from "../../db.js";
import { queryAllAsync } from "../../db-async.js";
import { getSearchProvider, DEFAULT_PROVIDER } from "./provider.js";
import { getConfiguration, getConfigurationAsync } from "./config.js";
import { searchableObjectTypes, searchableObjectTypesAsync, searchableObjectTypeCodes, searchableObjectTypeCodesAsync } from "./registry.js";
import { normalizeSearchQuery, highlightText } from "./query.js";
import { listSearchHistory, listSearchHistoryAsync } from "./history.js";
import { normalizeText } from "./validation.js";
import { buildSecurityContext, buildSecurityContextAsync } from "../security/context.js";
import { buildSearchSecurityPredicate, buildSearchSecurityPredicateAsync } from "../security/row-security.js";

function collectTags(db, where, params, term, limit) {
  const rows = queryAll(
    db,
    `SELECT tags_json FROM search_index i WHERE ${where} ${term ? "AND lower(i.tags_json::text) ILIKE ?" : ""} LIMIT 2000`,
    term ? [...params, `%${term}%`] : params
  );
  const counts = new Map();
  for (const row of rows) {
    let tags = [];
    try {
      tags = JSON.parse(row.tags_json || "[]");
    } catch {
      tags = [];
    }
    for (const tag of tags) {
      const key = String(tag);
      if (term && !normalizeText(key).includes(term)) continue;
      counts.set(key, (counts.get(key) || 0) + 1);
    }
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, limit)
    .map(([value, count]) => ({ text: value, type: "tag", count }));
}

export function getSuggestions(db, input = {}, actor, options = {}) {
  const tenantId = Number(options.tenantId ?? actor?.tenant_id ?? 0);
  const config = getConfiguration(db, tenantId);
  const norm = normalizeSearchQuery(input, { config });
  const limit = Math.max(1, Math.min(Number(input.limit) || 10, 25));
  const term = normalizeText(norm.text);
  const availableTypes = searchableObjectTypeCodes(db, tenantId);
  const requestedTypes = norm.object_types.length
    ? norm.object_types.filter((code) => availableTypes.includes(code))
    : availableTypes;
  const suggestions = [];
  const seen = new Set();
  const push = (item) => {
    const key = `${item.type}:${normalizeText(item.text)}`;
    if (seen.has(key) || !item.text) return;
    seen.add(key);
    suggestions.push(item);
  };

  // Row level security applies to suggestions too so denied rows never leak
  // titles or tags through autocomplete.
  const securityContext = buildSecurityContext(db, actor, {
    tenantId,
    organizationId: actor?.organization_id,
    correlationId: options.correlationId,
    ip: options.ip,
  });
  const securityPredicate = requestedTypes.length
    ? buildSearchSecurityPredicate(db, securityContext, requestedTypes, options.action || "read")
    : { enforced: false, sql: null, params: [] };

  for (const entry of listSearchHistory(db, {
    tenantId,
    actorId: actor?.id,
    limit,
    q: term,
  })) {
    push({ text: entry.query, type: "recent", count: undefined, executed_at: entry.executed_at });
  }

  for (const type of searchableObjectTypes(db, tenantId)) {
    if (term && !normalizeText(type.name).includes(term) && !normalizeText(type.code).includes(term)) continue;
    push({ text: type.name, type: "object_type", object_type: type.code, count: undefined });
  }

  if (requestedTypes.length) {
    const provider = getSearchProvider(options.provider || DEFAULT_PROVIDER);
    if (typeof provider.suggest === "function") {
      const rows = provider.suggest(db, norm, {
        allowedTypes: requestedTypes,
        tenantId,
        scope: "tenant",
        limit,
        securityPredicate: securityPredicate.enforced ? securityPredicate : null,
      });
      for (const row of rows) {
        push({ text: row.value, type: "title", object_type: row.object_type, count: row.count });
      }
    }
    let where = "i.tenant_id = ?";
    let whereParams = [tenantId];
    if (securityPredicate.enforced) {
      where += ` AND (${securityPredicate.sql})`;
      whereParams = [...whereParams, ...securityPredicate.params];
    }
    for (const tag of collectTags(db, where, whereParams, term, limit)) push(tag);
  }

  const items = suggestions.slice(0, limit).map((item) => ({
    ...item,
    highlighted: term ? highlightText(item.text, [term]) : undefined,
  }));
  return { query: norm.text, suggestions: items };
}

async function collectTagsAsync(db, where, params, term, limit) {
  const rows = await queryAllAsync(
    db,
    `SELECT tags_json FROM search_index i WHERE ${where} ${term ? "AND lower(i.tags_json::text) ILIKE ?" : ""} LIMIT 2000`,
    term ? [...params, `%${term}%`] : params
  );
  const counts = new Map();
  for (const row of rows) {
    let tags = [];
    try {
      tags = JSON.parse(row.tags_json || "[]");
    } catch {
      tags = [];
    }
    for (const tag of tags) {
      const key = String(tag);
      if (term && !normalizeText(key).includes(term)) continue;
      counts.set(key, (counts.get(key) || 0) + 1);
    }
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, limit)
    .map(([value, count]) => ({ text: value, type: "tag", count }));
}

export async function getSuggestionsAsync(db, input = {}, actor, options = {}) {
  const tenantId = Number(options.tenantId ?? actor?.tenant_id ?? 0);
  const config = await getConfigurationAsync(db, tenantId);
  const norm = normalizeSearchQuery(input, { config });
  const limit = Math.max(1, Math.min(Number(input.limit) || 10, 25));
  const term = normalizeText(norm.text);
  const availableTypes = await searchableObjectTypeCodesAsync(db, tenantId);
  const requestedTypes = norm.object_types.length
    ? norm.object_types.filter((code) => availableTypes.includes(code))
    : availableTypes;
  const suggestions = [];
  const seen = new Set();
  const push = (item) => {
    const key = `${item.type}:${normalizeText(item.text)}`;
    if (seen.has(key) || !item.text) return;
    seen.add(key);
    suggestions.push(item);
  };

  // Row level security applies to suggestions too so denied rows never leak
  // titles or tags through autocomplete.
  const securityContext = await buildSecurityContextAsync(db, actor, {
    tenantId,
    organizationId: actor?.organization_id,
    correlationId: options.correlationId,
    ip: options.ip,
  });
  const securityPredicate = requestedTypes.length
    ? await buildSearchSecurityPredicateAsync(db, securityContext, requestedTypes, options.action || "read")
    : { enforced: false, sql: null, params: [] };

  for (const entry of await listSearchHistoryAsync(db, {
    tenantId,
    actorId: actor?.id,
    limit,
    q: term,
  })) {
    push({ text: entry.query, type: "recent", count: undefined, executed_at: entry.executed_at });
  }

  for (const type of await searchableObjectTypesAsync(db, tenantId)) {
    if (term && !normalizeText(type.name).includes(term) && !normalizeText(type.code).includes(term)) continue;
    push({ text: type.name, type: "object_type", object_type: type.code, count: undefined });
  }

  if (requestedTypes.length) {
    const provider = getSearchProvider(options.provider || DEFAULT_PROVIDER);
    const suggestFn = provider.suggestAsync || provider.suggest;
    if (typeof suggestFn === "function") {
      const rows = await suggestFn(db, norm, {
        allowedTypes: requestedTypes,
        tenantId,
        scope: "tenant",
        limit,
        securityPredicate: securityPredicate.enforced ? securityPredicate : null,
      });
      for (const row of rows) {
        push({ text: row.value, type: "title", object_type: row.object_type, count: row.count });
      }
    }
    let where = "i.tenant_id = ?";
    let whereParams = [tenantId];
    if (securityPredicate.enforced) {
      where += ` AND (${securityPredicate.sql})`;
      whereParams = [...whereParams, ...securityPredicate.params];
    }
    for (const tag of await collectTagsAsync(db, where, whereParams, term, limit)) push(tag);
  }

  const items = suggestions.slice(0, limit).map((item) => ({
    ...item,
    highlighted: term ? highlightText(item.text, [term]) : undefined,
  }));
  return { query: norm.text, suggestions: items };
}
