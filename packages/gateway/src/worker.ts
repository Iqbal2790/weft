import { createGatewayApp } from "./app.js";
import {
  DurableObjectStateStore,
  WeftCoordinatorDO,
  type DurableObjectNamespaceLike,
} from "./store/durable-object.js";
import { KvStateStore, type KVNamespaceLike } from "./store/kv.js";
import { MemoryStateStore } from "./store/memory.js";

export { WeftCoordinatorDO };

export interface WorkerEnv {
  WEFT_COORDINATOR?: DurableObjectNamespaceLike;
  WEFT_KV?: KVNamespaceLike;
  WEFT_ADMIN_TOKEN?: string;
  WEFT_NODE_TOKEN?: string;
}

const fallbackStore = new MemoryStateStore();

export default {
  async fetch(request: Request, env: WorkerEnv): Promise<Response> {
    const store = env.WEFT_COORDINATOR
      ? new DurableObjectStateStore(env.WEFT_COORDINATOR)
      : env.WEFT_KV
        ? new KvStateStore(env.WEFT_KV)
        : fallbackStore;

    const app = createGatewayApp({
      store,
      adminToken: env.WEFT_ADMIN_TOKEN,
      nodeToken: env.WEFT_NODE_TOKEN,
    });
    return app.fetch(request);
  },
};
