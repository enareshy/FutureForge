// How node-postgres hands values to the application. One place, shared by the worker-thread facade and the async pool.
//
//   bigint (20) and numeric (1700)  -> JS numbers, which is what the application was written against.
//   timestamptz (1184)              -> UTC text "YYYY-MM-DD HH:MM:SS", the platform's long-standing timestamp text (what the
//                                      column defaults and the application's own clock helpers produced before the columns
//                                      became real timestamps). Without this node-postgres returns Date objects, which would
//                                      not survive JSON, string comparison or the code that parses these strings.
//                                      Precision is whole seconds, as it always was for these columns.
//   jsonb (3802)                    -> the JSON text, not a parsed object (node-postgres would parse it): every caller already
//                                      JSON.parses what it reads. Note PostgreSQL writes jsonb text normalised, with a space
//                                      after ':' and ',' and keys in its own order.
export function installTypeParsers(pg) {
  pg.types.setTypeParser(20, (v) => (v === null ? null : Number(v)));
  pg.types.setTypeParser(1700, (v) => (v === null ? null : Number(v)));
  pg.types.setTypeParser(1184, timestamptzToText);
  // jsonb (3802) stays TEXT for the application: it parses it itself, as it did when these columns were TEXT.
  pg.types.setTypeParser(3802, (v) => v);
}

export function timestamptzToText(v) {
  if (v === null) return null;
  const ms = Date.parse(v.replace(" ", "T").replace(/([+-]\d{2})$/, "$1:00"));
  if (Number.isNaN(ms)) return v; // 'infinity' and the like pass through untouched
  return new Date(ms).toISOString().replace("T", " ").slice(0, 19);
}
