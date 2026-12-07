// The solver registry. A solver is a function (problem, profile) => proposal; the first one is the rule-based list solver. An optimising solver (a constraint solver run as a
// sidecar, say) registers itself the same way and is chosen by the profile's `solver`, with no change to the database code or the screens.
import { listSolver } from "./solvers/list.js";
import { cpsatSolver } from "./solvers/cpsat.js";
import { optimiseSolver } from "./solvers/optimise.js";

const solvers = new Map([["list", listSolver], ["optimise", optimiseSolver], ["cpsat", cpsatSolver]]);

export function registerSolver(name, fn) {
  if (!name || typeof fn !== "function") throw new Error("registerSolver needs a name and a function");
  solvers.set(String(name), fn);
}

export const hasSolver = (name) => solvers.has(String(name));

/** The proposal for a problem; the constraint solver talks to a service, so the answer may be a promise (callers await it). */
export function solve(problem, profile = problem.profile) {
  const name = (profile && profile.solver) || "list";
  const fn = solvers.get(name);
  if (!fn) throw new Error(`Unknown solver "${name}"; known: ${[...solvers.keys()].join(", ")}`);
  return fn(problem, profile || {});
}
