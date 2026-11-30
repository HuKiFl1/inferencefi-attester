// Two attester nodes, 2-of-3, replaying upstream's devnet capture and pulling each other's signatures.
// Uses the well-known THROWAWAY test keys (derived from public labels at runtime). Local only.
import { hexToBytes } from "../src/bytes.js";
import { createApi } from "../src/api/server.js";
import { validateAttesterSet } from "../src/attest/quorum.js";
import { AttesterSigner } from "../src/attest/signer.js";
import { createLogger } from "../src/log.js";
import { AttesterNode, type NodeConfig } from "../src/node/attester.js";
import { ReplaySource } from "../src/source/jsonl.js";
import { Store } from "../src/store/db.js";
import { TEST_CHAIN_ID, TEST_CONTRACT, testAddress, testKey } from "./test-keys.js";

const replay = new URL("../examples/devnet-replay.jsonl", import.meta.url).pathname;
const basePort = Number(process.env.PORT ?? 47821);
const host = process.env.HOST ?? "127.0.0.1";

const ports = [basePort, basePort + 1];
const cfg = (peer: string): NodeConfig => ({
  genesis: "0x99c172c095340ace980631f9123544c6bebd4839f3437e463533422d8be2d631",
  startBlock: 4548551,
  epochMaxBlocks: 100_000,
  epochMinBlocks: 1,
  domain: { chainId: TEST_CHAIN_ID, verifyingContract: TEST_CONTRACT },
  attesterSet: validateAttesterSet({ attesters: [1, 2, 3].map(testAddress), threshold: 2 }),
  reorgCheckEpochs: 16,
  checkLeafBlocks: true,
  resignAfterReorg: false,
  maxEpochsPerTick: 8,
  peers: [peer],
});

const nodes = ports.map((port, i) => {
  const log = createLogger({ write: (l) => process.stdout.write(`[node${i + 1}] ${l}\n`) });
  const node = new AttesterNode(
    cfg(`http://127.0.0.1:${ports[1 - i]}`),
    ReplaySource.fromFile(replay, { revealPerTick: Number(process.env.REPLAY_REVEAL_PER_TICK ?? 0) }),
    new Store(":memory:"),
    new AttesterSigner(hexToBytes(testKey(i + 1))),
    log,
  );
  createApi(node).listen(port, host, () => log.info("listening", { url: `http://${host}:${port}`, signer: node.signer!.address }));
  return node;
});

const loop = async () => {
  for (const n of nodes) await n.tick().catch(() => undefined);
  setTimeout(loop, Number(process.env.POLL_INTERVAL_MS ?? 2000));
};
setTimeout(loop, 300);
