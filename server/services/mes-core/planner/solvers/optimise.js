// The optimising solver: a local search around the rule-based list solver (docs/MES_PLANNING.md). Every candidate is a dispatch order of the work orders, turned into a schedule
// by the list solver (rule SEQUENCE), so every constraint the list solver keeps (calendars, resources, bookings, predecessors, locked operations) is kept here too. The search
// starts from the best of the dispatch rules and improves it by moving work orders around, scoring lateness and changeover time. It is seeded and capped by the number of
// schedules tried (and a time limit as a safety), so the same problem gives the same answer, and it never returns anything worse than the best rule.
import { listSolver } from "./list.js";

const RULES = ["EDD", "PRIORITY", "CRITICAL_RATIO", "SPT", "LPT", "FIFO"];
export const DEFAULT_WEIGHTS = Object.freeze({ lateness: 1, lateOrders: 60, changeover: 1, unplaced: 10000 });

/** The score of a proposal (lower is better): lateness, late orders, changeover time and operations left unplaced, with the weights given. */
export function scoreProposal(p, weights = {}) {
  const w = { ...DEFAULT_WEIGHTS, ...weights };
  const k = p.kpis;
  return k.totalLatenessMinutes * w.lateness + k.ordersLate * w.lateOrders + (k.changeoverMinutes || 0) * w.changeover + p.unplaced.length * w.unplaced;
}

// A small seeded generator (mulberry32), so a run can be repeated exactly.
function random(seed) {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

export function optimiseSolver(problem, profile = problem.profile) {
  const prof = { ...profile };
  const weights = { ...DEFAULT_WEIGHTS, ...(prof.weights || {}) };
  const maxEvaluations = Math.max(0, Math.min(5000, Number(prof.maxEvaluations ?? 300)));
  const deadline = Date.now() + Math.max(1, Math.min(30, Number(prof.timeLimitSeconds ?? 5))) * 1000;
  const run = (extra) => listSolver(problem, { ...prof, solver: "list", ...extra });
  const scoreOf = (p) => scoreProposal(p, weights);

  let evaluations = 0;
  let best = null; let bestScore = Infinity; let bestRule = prof.rule || "EDD";
  const first = RULES.includes(prof.rule) ? [prof.rule, ...RULES.filter((r) => r !== prof.rule)] : RULES;
  for (const rule of first) {
    const p = run({ rule }); evaluations += 1;
    const s = scoreOf(p);
    if (s < bestScore) { best = p; bestScore = s; bestRule = rule; }
  }
  const baseline = bestScore;

  // The dispatch order of the best rule: work orders by when their first movable operation starts.
  const movable = new Map();
  for (const p of best.placements) { const t = Date.parse(p.start); if (!movable.has(p.workOrder) || t < movable.get(p.workOrder)) movable.set(p.workOrder, t); }
  let sequence = [...movable].sort((a, b) => a[1] - b[1] || a[0].localeCompare(b[0])).map(([wo]) => wo);

  if (sequence.length > 1 && maxEvaluations > 0) {
    const rnd = random(problem.operations.reduce((t, o) => (t * 31 + Number(o.id)) >>> 0, 17) + sequence.length);
    let current = sequence; let currentScore = bestScore;
    for (let i = 0; i < maxEvaluations && Date.now() < deadline && bestScore > 0; i += 1) {
      const next = [...current];
      const a = Math.floor(rnd() * next.length);
      let b = Math.floor(rnd() * next.length);
      if (a === b) b = (b + 1) % next.length;
      if (rnd() < 0.5) { const t = next[a]; next[a] = next[b]; next[b] = t; } // swap
      else { const [x] = next.splice(a, 1); next.splice(b, 0, x); } // move
      const p = run({ rule: "SEQUENCE", sequence: next }); evaluations += 1;
      const s = scoreOf(p);
      if (s <= currentScore) { current = next; currentScore = s; } // sideways moves are allowed: they let the search cross flat stretches
      if (s < bestScore) { best = p; bestScore = s; bestRule = "SEQUENCE"; sequence = next; }
    }
  }
  return { ...best, kpis: { ...best.kpis, optimiser: { rule: bestRule, evaluations, baseline, score: bestScore, improvement: Math.round((baseline - bestScore) * 100) / 100 } } };
}
