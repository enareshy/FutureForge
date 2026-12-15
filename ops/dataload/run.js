// Orchestration shared by the command line and the tests: measure, name the slowest queries, check index proposals, report.
import { measureFlows, slowestStatements, appRoleHandle, searchQueries } from "./loadtest.js";
import { buildReport, proposeIndexes, proposeAndCheck } from "./report.js";
import { prng } from "./generate.js";

/**
 * `loaded` is what loadProfile returned. `db` is the owner handle. With `rls`, a second pass runs as the application role
 * with the tenant wall on and the verdicts are taken from it. `checkProposals` builds and drops the proposed indexes.
 */
export async function runLoadTest(db, profile, loaded, { rls = true, checkProposals = true, log = () => {} } = {}) {
  log("measuring as the database owner");
  const owner = await measureFlows(db, loaded, profile, { rls: false });
  let app = null;
  if (rls) {
    log("measuring as the application role, tenant wall on");
    app = await measureFlows(await appRoleHandle(db), loaded, profile, { rls: true });
  }
  const statements = [...owner.statements, ...(app?.statements ?? [])];
  const slowest = await slowestStatements(db, statements);
  const { statements: _o, ...ownerSummary } = owner;
  const appSummary = app ? (({ statements: _s, ...rest }) => rest)(app) : null;
  let proposals = proposeIndexes({ measured: appSummary ?? ownerSummary, slowest });
  if (checkProposals && proposals.length) {
    const byCode = new Map(loaded.customers.map((c) => [c.code, c]));
    proposals = await proposeAndCheck(db, proposals, (p) => {
      const customer = byCode.get(p.customer);
      const s = searchQueries(customer, prng(11)).find((x) => x.name === p.query);
      return s ? { sql: s.sql, params: [customer.tenant_id, ...s.params()] } : null;
    });
  }
  return buildReport({ profile, load: { rows: loaded.rows, ms: loaded.ms, rows_per_min: loaded.rows_per_min }, measured: ownerSummary, measuredRls: appSummary, slowest, proposals });
}
