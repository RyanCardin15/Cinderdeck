import { AGENTIC_GRAPH_METHOD } from "@cinderdeck/contracts/deckhand/agenticGraph";
import { createEnvironmentRpcCommand } from "@cinderdeck/client-runtime/state/runtime";
import { connectionAtomRuntime } from "../connection/runtime";

export const scanAgenticGraph = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "deckhand:agentic-graph-scan",
  tag: AGENTIC_GRAPH_METHOD,
});
