// Entry of the long-running Node deploy (npm run build && npm start). See docs/deploy-node.md.
import { startNodeServer } from "../server/src/platform/node";

startNodeServer();
