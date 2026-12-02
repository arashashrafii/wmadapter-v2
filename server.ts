import "dotenv/config";

import { loadConfig } from "./src/config";
import { bootstrap } from "./src/server/app/bootstrap";
import { createAppContext } from "./src/server/app/context";
import { createApp } from "./src/server/app/index";

/**
 * WMAdapter v2 entrypoint.
 *
 * The HTTP surface lives in `src/server/app/routes/*`; this file only wires the
 * process together so tests can import the app factory directly.
 */
const config = loadConfig();
const ctx = createAppContext(config);
const app = createApp(ctx);

void bootstrap(ctx, app);
