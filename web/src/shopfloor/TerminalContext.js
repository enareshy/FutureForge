import { createContext, useContext } from "react";
import { mes } from "../api.js";

// The page provides a terminal that keeps work on the device when the network is gone. Rendered without one (a test, another page), the panel calls the server directly.
const direct = {
  start: (workOrder, operation, body) => mes.start(workOrder, operation, body),
  pause: (execution, body) => mes.pause(execution, body),
  resume: (execution) => mes.resume(execution),
  consume: (execution, body) => mes.consume(execution, body),
  measure: (execution, body) => mes.measure(execution, body),
  step: (execution, body) => mes.completeStep(execution, body.step, { acknowledged: body.acknowledged }),
  stepNotDone: (execution, body) => mes.stepNotDone(execution, body.step, { reason: body.reason }),
  end: (execution, body) => mes.end(execution, body),
};

export const TerminalContext = createContext(null);
export const useTerminal = () => useContext(TerminalContext) || direct;
