import { handleNetlify } from "../../server/src/platform/netlify";

export default handleNetlify;

// /.well-known/agent-card.json: the A2A Agent Card (rewritten to /api/a2a/agent-card.json in handleNetlify)
export const config = { path: ["/api/*", "/.well-known/agent-card.json", "/.well-known/agent.json"] };
