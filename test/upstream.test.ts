import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { type Hex, hexToBytes } from "../src/bytes.js";
import { aggregate, validateAttesterSet } from "../src/attest/quorum.js";
import { recoverSigner } from "../src/attest/ecdsa.js";
import { buildEpoch, msgFromJson } from "../src/epoch/builder.js";
import { processProof } from "../src/format/merkle.js";
import { FlopReceiptRootModel } from "../src/format/receiptRoot.js";
import { LEAF_TYPE, leafOf, settlementFromJson, type SettlementJson } from "../src/format/settlement.js";
import { ROOT_TYPE, digest712 } from "../src/format/rootmsg.js";
import { captureToRecords, ReplaySource } from "../src/source/jsonl.js";
import { DEVNET_GENESIS, TEST_CHAIN_ID, TEST_CONTRACT, makeNode, signer, testAddress, upstreamEpoch, upstreamHealth, upstreamRows } from "./helpers.js";

const fx = upstreamEpoch();
const rows = upstreamRows().data;
const health = upstreamHealth();
const finalized = { number: health.writer.sourceFinalizedHead, hash: health.writer.sourceFinalizedHash as Hex };
const FROM = Number(fx.msg.fromBlock);

describe("vendored upstream fixtures (flop-receipt-root v0.3.2, plus jobId 19042c3)", () => {
  it("are byte-identical to the manifest in SOURCE.md", () => {
    const manifest = readFileSync(new URL("./fixtures/upstream/SOURCE.md", import.meta.url), "utf8");
    const entries = [...manifest.matchAll(/^\| `([^`]+)` \| `([0-9a-f]{64})` \|$/gm)];
    expect(entries.length).toBe(5);
    for (const [, file, sha] of entries) {
      const bytes = readFileSync(new URL(`./fixtures/upstream/${file}`, import.meta.url));
      expect(createHash("sha256").update(bytes).digest("hex"), file).toBe(sha);
    }
  });

  it("the type strings are upstream's", () => {
    expect(LEAF_TYPE).toBe("FlopSettlementLeaf(bytes32 genesis,bytes32 channelId,uint64 settledBlock,bytes32 settledBlockHash,uint32 eventIndex,bytes32 agent,bytes32 miner,bytes32 modelHash,uint128 aggregateGn,uint128 minerPaid,uint128 burned,uint128 escrow)");
    expect(ROOT_TYPE).toBe("ReceiptRoot(bytes32 genesis,uint64 epoch,uint64 fromBlock,uint64 toBlock,bytes32 toBlockHash,uint32 count,bytes32 root)");
  });
});

describe("epoch builder vs upstream test/fixtures/epoch.json", () => {
  const built = buildEpoch({ rows, genesis: DEVNET_GENESIS, epoch: 1, fromBlock: FROM, to: finalized });

  it("reproduces the signed message exactly", () => {
    expect(built.msg).toEqual(fx.msg);
    expect(fx.msg.count).toBe("99");
    expect(built.msg.root).toBe("0xa206e48eb9f205159376342e55894635df3a52e7d190aa1ca740c7ac4d50a511");
  });

  it("reproduces all 99 items (fields, leaf, proof) in upstream's order", () => {
    expect(built.items.length).toBe(fx.items.length);
    expect(built.items.map(({ fields, leaf, proof }) => ({ fields, leaf, proof }))).toEqual(fx.items);
  });

  it("reproduces the dropped counts and totals", () => {
    const { notFinal, beforeFrom, notSettled } = built.dropped;
    expect({ notFinal, beforeFrom, notSettled }).toEqual(fx.dropped);
    expect(built.dropped.duplicate).toBe(0);
    expect(built.totals).toEqual(fx.totals);
  });

  it("is independent of row order and of repeated rows", () => {
    const shuffled = [...rows].reverse();
    const repeated = [...shuffled, ...rows.slice(0, 10)];
    const again = buildEpoch({ rows: repeated, genesis: DEVNET_GENESIS, epoch: 1, fromBlock: FROM, to: finalized });
    expect(again.msg).toEqual(fx.msg);
    expect(again.items.map((i) => i.leaf)).toEqual(fx.items.map((i) => i.leaf));
    expect(again.dropped.duplicate).toBe(10);
  });

  it("reproduces the EIP-712 digest", () => {
    expect(digest712(msgFromJson(built.msg), BigInt(fx.chainId), fx.contract)).toBe(fx.digest);
  });

  it("every fixture leaf rehashes from its fields and its proof reaches the root", () => {
    for (const it of fx.items) {
      expect(leafOf(settlementFromJson(it.fields as unknown as SettlementJson))).toBe(it.leaf);
      expect(processProof(it.leaf, it.proof)).toBe(fx.msg.root);
    }
  });

  it("the FlopReceiptRoot model accepts the root and verifies every receipt", () => {
    const m = new FlopReceiptRootModel({ genesis: DEVNET_GENESIS, startBlock: BigInt(FROM), chainId: TEST_CHAIN_ID, verifyingContract: TEST_CONTRACT });
    m.submit(msgFromJson(built.msg), true);
    for (const it of built.items) expect(m.verify(1n, settlementFromJson(it.fields), it.proof)).toBe(true);
    const s0 = settlementFromJson(built.items[0]!.fields);
    expect(m.verify(1n, { ...s0, minerPaid: s0.minerPaid + 1n }, built.items[0]!.proof)).toBe(false);
  });
});

describe("attester signatures vs the fixture", () => {
  it("the fixture's attester set is the three public test keys", () => {
    expect(validateAttesterSet({ attesters: [1, 2, 3].map(testAddress), threshold: 2 }).attesters).toEqual(fx.attesters);
  });

  it("test keys 1 and 2 reproduce the fixture's signatures byte for byte, sorted by signer", () => {
    const set = validateAttesterSet({ attesters: fx.attesters, threshold: fx.threshold });
    const agg = aggregate(set, fx.digest, [signer(1).signDigest(fx.digest), signer(2).signDigest(fx.digest)]);
    expect(agg.quorum).toBe(true);
    expect(agg.signatures).toEqual(fx.sigs);
  });

  it("the fixture's signatures recover to attesters and meet the 2-of-3 threshold", () => {
    const set = validateAttesterSet({ attesters: fx.attesters, threshold: fx.threshold });
    const agg = aggregate(set, fx.digest, fx.sigs);
    expect(agg.rejected).toEqual([]);
    expect(agg.signers).toEqual(fx.sigs.map((s) => recoverSigner(fx.digest, s)));
    expect(agg.quorum).toBe(true);
  });
});

describe("full node pipeline (replay source -> builder -> SQLite -> signer) vs the fixture", () => {
  it("epoch 1 is upstream's epoch, and 2-of-3 aggregation yields the fixture's signed root", async () => {
    const source = new ReplaySource(captureToRecords(upstreamRows(), health));
    const { node, store } = makeNode(source, { genesis: DEVNET_GENESIS, startBlock: FROM, epochMaxBlocks: 1_000_000 }, 1);
    const r = await node.tick();
    expect(r.built).toEqual([1]);
    expect(r.signed).toEqual([1]);
    const e = store.activeEpoch(1)!;
    expect(e.msg).toEqual(fx.msg);
    expect(e.digest).toBe(fx.digest);
    const leaves = store.leaves(e.id);
    expect(leaves.map(({ fields, leaf, proof }) => ({ fields, leaf, proof }))).toEqual(fx.items);

    expect(node.signedRoot(e).quorum).toBe(false);
    const sr = node.addSignature(1, signer(2).signDigest(fx.digest), "test");
    expect(sr.quorum).toBe(true);
    expect(sr.signatures).toEqual(fx.sigs);
    for (const sig of sr.signatures) expect(fx.attesters).toContain(recoverSigner(sr.digest, sig));
    expect(hexToBytes(sr.signatures[0]!).length).toBe(65);
  });
});
