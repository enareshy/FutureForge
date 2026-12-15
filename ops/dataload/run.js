// Orchestration shared by the command line and the tests: measure, name the slowest queries, check index proposals, report.
import { measureFlows, slowestStatements, appRoleHandle, searchQueries, statementOf } from "./loadtest.js";
import { measureHttp } from "./http.js";
import { listSizeClasses } from "../../server/services/registry/limits.ts";
import { buildReport, proposeIndexes, proposeAndCheck } from "./report.js";
import { prng } from "./generate.js";

/**
 * `loaded` is what loadProfile returned. `db` is the owner handle. With `rls`, a second pass runs as the application role
 * with the tenant wall on and the verdicts are taken from it. `checkProposals` builds and drops the proposed indexes.
 */
export async function runLoadTest(db, profile, loaded, { rls = true, http = true, checkProposals = true, log = () => {} } = {}) {
  log("measuring as the database owner");
  const owner = await measureFlows(db, loaded, profile, { rls: false });
  let app = null;
  if (rls) {
    log("measuring as the application role, tenant wall on");
    app = await measureFlows(await appRoleHandle(db), loaded, profile, { rls: true });
  }
  let overHttp = null;
  if (http) {
    log("measuring through HTTP (sign-in, JSON, permission checks and the fairness limiter included)");
    overHttp = await measureHttp(db, loaded, profile, { log });
  }
  const statements = [...owner.statements, ...(app?.statements ?? [])];
  const slowest = await slowestStatements(db, statements);
  const { statements: _o, ...ownerSummary } = owner;
  const appSummary = app ? (({ statements: _s, ...rest }) => rest)(app) : null;
  const sizeClasses = await listSizeClasses(db); // the limits are what an operator set, read now
  let proposals = proposeIndexes({ measured: appSummary ?? ownerSummary, slowest });
  if (checkProposals && proposals.length) {
    const byCode = new Map(loaded.customers.map((c) => [c.code, c]));
    proposals = await proposeAndCheck(db, proposals, (p) => {
      const customer = byCode.get(p.customer);
      const s = searchQueries(customer, prng(11)).find((x) => x.name === p.query);
      return s ? statementOf(customer, s) : null;
    });
  }
  return buildReport({ profile, load: { rows: loaded.rows, ms: loaded.ms, rows_per_min: loaded.rows_per_min }, measured: ownerSummary, measuredRls: appSummary, measuredHttp: overHttp, slowest, proposals, sizeClasses });
}
