import { readFileSync } from "node:fs";
import { type Hex, bytesToHex, hexToBytes, utf8 } from "../src/bytes.js";
import { keccak256 } from "../src/hash/index.js";
import { validateAttesterSet } from "../src/attest/quorum.js";
import { AttesterSigner } from "../src/attest/signer.js";
import type { RawSettlementRow } from "../src/flop/rows.js";
import { AttesterNode, type NodeConfig } from "../src/node/attester.js";
import { MemorySource } from "../src/source/memory.js";
import type { EventSource } from "../src/source/types.js";
import { Store } from "../src/store/db.js";
import { TEST_CHAIN_ID, TEST_CONTRACT, testAddress, testKey } from "../scripts/test-keys.js";

export { TEST_CHAIN_ID, TEST_CONTRACT, testAddress, testKey };

const fixtures = new URL("./fixtures/", import.meta.url);
export const readJson = <T = any>(rel: string): T => JSON.parse(readFileSync(new URL(rel, fixtures), "utf8")) as T;

export interface UpstreamEpoch {
  note: string;
  chainId: number;
  contract: Hex;
  attesters: Hex[];
  threshold: number;
  digest: Hex;
  msg: { genesis: Hex; epoch: string; fromBlock: string; toBlock: string; toBlockHash: Hex; count: string; root: Hex };
  sigs: Hex[];
  dropped: { notFinal: number; beforeFrom: number; notSettled: number };
  totals: { minerPaid: string; aggregateGn: string };
  items: { fields: Record<string, string>; leaf: Hex; proof: Hex[] }[];
}

export const upstreamEpoch = () => readJson<UpstreamEpoch>("upstream/epoch.json");
export const upstreamRows = () => readJson<{ data: RawSettlementRow[] }>("upstream/devnet_settlements.json");
export const upstreamHealth = () => readJson<{ writer: { genesis: string; sourceFinalizedHead: number; sourceFinalizedHash: string; indexedHead: number } }>("upstream/devnet_health.json");
export const vectors = () => readJson("inferencefi/if-d8-v2.json");

export const DEVNET_GENESIS: Hex = "0x99c172c095340ace980631f9123544c6bebd4839f3437e463533422d8be2d631";

export const signer = (i: number) => new AttesterSigner(hexToBytes(testKey(i)));

/** Deterministic 32-byte label for synthetic chains. */
export const label = (s: string): Hex => bytesToHex(keccak256(utf8(`flop-attester-node/test/${s}`)));
export const GENESIS = label("genesis");

export function nodeConfig(o: Partial<NodeConfig> = {}): NodeConfig {
  return {
    genesis: GENESIS,
    startBlock: 1,
    epochMaxBlocks: 10,
    epochMinBlocks: 1,
    domain: { chainId: TEST_CHAIN_ID, verifyingContract: TEST_CONTRACT },
    attesterSet: validateAttesterSet({ attesters: [1, 2, 3].map(testAddress), threshold: 2 }),
    reorgCheckEpochs: 16,
    checkLeafBlocks: true,
    resignAfterReorg: false,
    maxEpochsPerTick: 8,
    peers: [],
    ...o,
  };
}

export function makeNode(source: EventSource, o: Partial<NodeConfig> = {}, signerIndex: number | null = 1, store = new Store(":memory:")) {
  const now = { t: 1_800_000_000_000 };
  const node = new AttesterNode(nodeConfig(o), source, store, signerIndex === null ? null : signer(signerIndex), undefined, undefined, () => now.t++);
  return { node, store };
}

/** A synthetic row in explorer shape with hex accounts. */
export function row(block: number, ch: number, o: Partial<RawSettlementRow> = {}, hash = label(`bh/${block}`)): RawSettlementRow {
  return {
    channelId: label(`ch/${ch}`),
    settledBlock: block,
    settledBlockHash: hash,
    eventIndex: 0,
    agent: label(`agent/${ch}`),
    miner: label(`miner/${ch}`),
    modelHash: label("model"),
    aggregateGn: "1000",
    minerPaid: "100",
    burned: "0",
    escrow: "10000",
    settlementEvent: "computeChannel.Settled",
    ...o,
  };
}

/** A chain of `n` blocks with canonical hashes `bh/<n>`, finalized at `finalized`. */
export function chain(n: number, finalized = n, genesis: Hex = GENESIS): MemorySource {
  const s = new MemorySource(genesis);
  for (let b = 1; b <= n; b++) s.setBlock(b, label(`bh/${b}`));
  s.setFinalized(finalized);
  return s;
}
