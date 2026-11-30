import { createApi } from "./api/server.js";
import { loadSignerFromEnv } from "./attest/signer.js";
import { type AppConfig, loadConfig } from "./config.js";
import { createLogger } from "./log.js";
import { AttesterNode } from "./node/attester.js";
import { CompositeSource, ExplorerIndexerSource, SubstrateRpcClient } from "./source/http.js";
import { ReplaySource } from "./source/jsonl.js";
import type { EventSource } from "./source/types.js";
import { Store } from "./store/db.js";

export function makeSource(cfg: AppConfig["source"]): EventSource {
  switch (cfg.kind) {
    case "replay":
      return ReplaySource.fromFile(cfg.file, { revealPerTick: cfg.revealPerTick });
    case "indexer":
      return new ExplorerIndexerSource(cfg.indexerUrl);
    case "indexer+rpc":
      return new CompositeSource(new ExplorerIndexerSource(cfg.indexerUrl), new SubstrateRpcClient(cfg.rpcUrl));
  }
}

async function main(): Promise<void> {
  const signer = loadSignerFromEnv(process.env);
  const cfg = loadConfig(process.env);
  const log = createLogger({ level: cfg.logLevel });
  const store = new Store(cfg.dbPath);
  const node = new AttesterNode(cfg.node, makeSource(cfg.source), store, signer, log);
  const server = createApi(node, { acceptSignatures: cfg.acceptSignatures, staleAfterMs: Math.max(60_000, cfg.pollIntervalMs * 10) });

  let timer: NodeJS.Timeout | undefined;
  let stopping = false;
  const loop = async () => {
    try {
      const r = await node.tick();
      if (r.built.length || r.signed.length || r.reorgedFrom !== null) log.info("tick", { finalized: r.finalized.number, built: r.built, signed: r.signed, reorgedFrom: r.reorgedFrom });
    } catch {
      // already logged and reflected in /health
    }
    if (!stopping) timer = setTimeout(loop, cfg.pollIntervalMs);
  };

  server.listen(cfg.port, cfg.host, () => {
    log.info("attester node listening", {
      url: `http://${cfg.host}:${cfg.port}`,
      source: node.source.name,
      genesis: cfg.node.genesis,
      signer: signer?.address ?? null,
      attesters: cfg.node.attesterSet.attesters,
      threshold: cfg.node.attesterSet.threshold,
      db: cfg.dbPath,
    });
    void loop();
  });

  const shutdown = (sig: string) => {
    stopping = true;
    if (timer) clearTimeout(timer);
    log.info("shutting down", { signal: sig });
    server.close(() => {
      store.close();
      process.exit(0);
    });
    setTimeout(() => process.exit(0), 5000).unref();
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}

main().catch((e: unknown) => {
  process.stderr.write(`fatal: ${e instanceof Error ? e.message : String(e)}\n`);
  process.exit(1);
});
