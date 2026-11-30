import { type Hex, isHex } from "./bytes.js";
import { validateAttesterSet } from "./attest/quorum.js";
import { ErrorCode, fail } from "./errors.js";
import type { Level } from "./log.js";
import type { NodeConfig } from "./node/attester.js";
import { checkUrl } from "./source/http.js";

export type SourceKind = "replay" | "indexer" | "indexer+rpc";

export interface AppConfig {
  readonly node: NodeConfig;
  readonly source:
    | { kind: "replay"; file: string; revealPerTick: number }
    | { kind: "indexer"; indexerUrl: string }
    | { kind: "indexer+rpc"; indexerUrl: string; rpcUrl: string };
  readonly dbPath: string;
  readonly host: string;
  readonly port: number;
  readonly pollIntervalMs: number;
  readonly logLevel: Level;
  readonly acceptSignatures: boolean;
}

type Env = Record<string, string | undefined>;

const req = (env: Env, k: string): string => {
  const v = env[k]?.trim();
  if (!v) fail(ErrorCode.CONFIG, `${k} is required`);
  return v;
};

const int = (env: Env, k: string, def?: number, min = 0): number => {
  const raw = env[k]?.trim();
  if (!raw) {
    if (def === undefined) fail(ErrorCode.CONFIG, `${k} is required`);
    return def;
  }
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < min) fail(ErrorCode.CONFIG, `${k} must be an integer >= ${min}`);
  return n;
};

const bool = (env: Env, k: string, def: boolean): boolean => {
  const raw = env[k]?.trim().toLowerCase();
  if (!raw) return def;
  if (["1", "true", "yes"].includes(raw)) return true;
  if (["0", "false", "no"].includes(raw)) return false;
  fail(ErrorCode.CONFIG, `${k} must be true or false`);
};

const hex = (env: Env, k: string, bytes: number): Hex => {
  const v = req(env, k).toLowerCase();
  if (!isHex(v, bytes)) fail(ErrorCode.CONFIG, `${k} must be ${bytes} bytes of 0x-hex`);
  return v;
};

/** Everything comes from the environment. There are no built-in endpoints, keys or networks. */
export function loadConfig(env: Env = process.env): AppConfig {
  const attesters = req(env, "ATTESTERS")
    .split(",")
    .map((s) => s.trim().toLowerCase() as Hex)
    .filter(Boolean);
  const attesterSet = validateAttesterSet({ attesters, threshold: int(env, "THRESHOLD", Math.floor(attesters.length / 2) + 1, 1) });
  const kind = (env.SOURCE?.trim() || "replay") as SourceKind;
  let source: AppConfig["source"];
  if (kind === "replay") source = { kind, file: req(env, "REPLAY_FILE"), revealPerTick: int(env, "REPLAY_REVEAL_PER_TICK", 0) };
  else if (kind === "indexer") source = { kind, indexerUrl: checkUrl(req(env, "FLOP_INDEXER_URL"), "FLOP_INDEXER_URL") };
  else if (kind === "indexer+rpc") {
    source = { kind, indexerUrl: checkUrl(req(env, "FLOP_INDEXER_URL"), "FLOP_INDEXER_URL"), rpcUrl: checkUrl(req(env, "FLOP_RPC_URL"), "FLOP_RPC_URL") };
  } else fail(ErrorCode.CONFIG, `SOURCE must be replay, indexer or indexer+rpc`);

  const peers = (env.PEER_URLS ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .map((u) => checkUrl(u, "PEER_URLS entry"));
  const level = (env.LOG_LEVEL?.trim() || "info") as Level;
  if (!["debug", "info", "warn", "error"].includes(level)) fail(ErrorCode.CONFIG, "LOG_LEVEL must be debug, info, warn or error");

  return {
    node: {
      genesis: hex(env, "GENESIS", 32),
      startBlock: int(env, "START_BLOCK"),
      epochMaxBlocks: int(env, "EPOCH_MAX_BLOCKS", 3600, 1),
      epochMinBlocks: int(env, "EPOCH_MIN_BLOCKS", 1, 1),
      domain: { chainId: BigInt(int(env, "CHAIN_ID", undefined, 1)), verifyingContract: hex(env, "VERIFYING_CONTRACT", 20) },
      attesterSet,
      reorgCheckEpochs: int(env, "REORG_CHECK_EPOCHS", 16, 1),
      checkLeafBlocks: bool(env, "CHECK_LEAF_BLOCKS", true),
      resignAfterReorg: bool(env, "RESIGN_AFTER_REORG", false),
      maxEpochsPerTick: int(env, "MAX_EPOCHS_PER_TICK", 8, 1),
      peers,
    },
    source,
    dbPath: env.DB_PATH?.trim() || "./data/attester.sqlite",
    host: env.HOST?.trim() || "127.0.0.1",
    port: int(env, "PORT", 47821, 1),
    pollIntervalMs: int(env, "POLL_INTERVAL_MS", 6000, 100),
    logLevel: level,
    acceptSignatures: bool(env, "ACCEPT_SIGNATURES", true),
  };
}
