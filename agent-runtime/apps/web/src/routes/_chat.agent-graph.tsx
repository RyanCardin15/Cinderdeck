import { createFileRoute } from "@tanstack/react-router";

import { AgentGraphPage } from "../components/agentGraph/AgentGraphPage";

export const Route = createFileRoute("/_chat/agent-graph")({
  component: AgentGraphPage,
});
