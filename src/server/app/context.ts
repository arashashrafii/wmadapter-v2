import type { AppConfig } from "../../config";
import { InferenceJobStore } from "../../jobs";
import { GatewayState } from "../../state";
import { SimulatedBrowserDriver } from "../browserDriver";
import { ResilienceManager } from "../resilience";
import { SmartGatewayRouter } from "../routerV2";
import { createStoreRepository } from "../sqliteStore";
import type { FileStoreRepository } from "../store";

/**
 * Composition root state.
 *
 * Everything a route needs hangs off this object instead of module-level
 * singletons, so tests can build an isolated gateway and future adapters can be
 * swapped without touching HTTP handlers.
 */
export interface AppContext {
  readonly config: AppConfig;
  readonly store: FileStoreRepository;
  readonly resilience: ResilienceManager;
  readonly router: SmartGatewayRouter;
  readonly state: GatewayState;
  readonly jobs: InferenceJobStore;
  readonly startedAtMs: number;
}

export function createAppContext(config: AppConfig): AppContext {
  const store = createStoreRepository();
  const resilience = new ResilienceManager(store);
  const router = new SmartGatewayRouter(store, resilience, new SimulatedBrowserDriver());
  return {
    config,
    store,
    resilience,
    router,
    state: new GatewayState(),
    jobs: new InferenceJobStore(config.server.async_job_retention_ms / 1000),
    startedAtMs: Date.now(),
  };
}
