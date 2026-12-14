// How node-postgres hands values to the application. One place, shared by the worker-thread facade and the async pool.
//
//   bigint (20) and numeric (1700)  -> JS numbers, which is what the application was written against.
//   timestamptz (1184)              -> an ISO-8601 UTC string ("2026-12-14T12:00:00.000Z"), the same shape the application
//                                      already writes and compares. Without this node-postgres returns Date objects, which
//                                      would not survive JSON, string comparison or the audit hash chain unchanged.
export function installTypeParsers(pg) {
  pg.types.setTypeParser(20, (v) => (v === null ? null : Number(v)));
  pg.types.setTypeParser(1700, (v) => (v === null ? null : Number(v)));
  pg.types.setTypeParser(1184, (v) => {
    if (v === null) return null;
    const ms = Date.parse(v.replace(/([+-]\d{2})$/, "$1:00"));
    return Number.isNaN(ms) ? v : new Date(ms).toISOString();
  });
}
