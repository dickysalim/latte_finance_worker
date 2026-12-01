import { WorkerEntrypoint } from "cloudflare:workers";
import { createAgentApp } from "./agent/app";
import { createApp } from "./app";

export default createApp();

const agentApp = createAgentApp();

/** Reached only through the agent worker's service binding, never from the internet. */
export class AgentApi extends WorkerEntrypoint<Cloudflare.Env> {
  fetch(request: Request) {
    return agentApp.fetch(request, this.env, this.ctx);
  }
}
