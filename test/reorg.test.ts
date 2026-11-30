import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { isReceiptRootError } from "../src/errors.js";
import { eventKey } from "../src/flop/rows.js";
import { MemorySource } from "../src/source/memory.js";
import { Store } from "../src/store/db.js";
import { GENESIS, chain, label, makeNode, row, signer } from "./helpers.js";

/** Blocks 1..20, settlements at 3, 7, 12, 15 and 18; two epochs of 10 blocks. */
function twoEpochs() {
  const src = chain(20);
  for (const [b, ch] of [[3, 1], [7, 2], [12, 3], [15, 4], [18, 5]] as const) src.addRow(row(b, ch));
  return src;
}

describe("reorg safety", () => {
  it("a changed pinned toBlockHash retires that epoch, keeps earlier ones, and rebuilds", async () => {
    const src = twoEpochs();
    const { node, store } = makeNode(src);
    expect((await node.tick()).built).toEqual([1, 2]);
    const e1 = store.activeEpoch(1)!;
    const old2 = store.activeEpoch(2)!;
    const oldLeaf15 = store.leaves(old2.id).find((l) => l.fields.settledBlock === "15")!.leaf;

    // Blocks 15..20 are replaced; the settlement at 15 now carries the new block hash and a different amount.
    for (let b = 15; b <= 20; b++) src.setBlock(b, label(`bh2/${b}`));
    src.addRow(row(15, 4, { minerPaid: "250" }, label("bh2/15")));
    src.addRow(row(18, 5, {}, label("bh2/18")));
    src.setFinalized(20);

    const r = await node.tick();
    expect(r.reorgedFrom).toBe(2);
    expect(r.built).toEqual([2]);

    expect(store.activeEpoch(1)).toEqual(e1);
    const new2 = store.activeEpoch(2)!;
    expect(new2.id).not.toBe(old2.id);
    expect(new2.msg.fromBlock).toBe("11");
    expect(new2.msg.toBlockHash).toBe(label("bh2/20"));
    expect(new2.msg.root).not.toBe(old2.msg.root);
    expect(new2.msg.count).toBe("3");

    const history = store.reorgedVersions(2);
    expect(history.map((h) => h.msg.root)).toEqual([old2.msg.root]);
    expect(history[0]!.reorgReason).toMatch(/toBlock 20/);

    expect(store.activeLeafByHash(oldLeaf15)).toBeNull();
    const new15 = store.leaves(new2.id).find((l) => l.fields.settledBlock === "15")!;
    expect(new15.fields.minerPaid).toBe("250");
    expect(store.activeLeafByHash(new15.leaf)?.epoch).toBe(2);
    expect(store.recentAlerts().map((a) => a.kind)).toContain("reorg");
  });

  it("does not re-sign a rebuilt epoch it already signed (equivocation guard) unless allowed", async () => {
    const src = twoEpochs();
    const { node, store } = makeNode(src);
    await node.tick();
    expect(store.signatures(store.activeEpoch(2)!.id).map((s) => s.signer)).toEqual([signer(1).address]);

    src.setBlock(20, label("bh2/20"));
    src.setFinalized(20);
    const r = await node.tick();
    expect(r.reorgedFrom).toBe(2);
    expect(r.signed).toEqual([]);
    expect(store.signatures(store.activeEpoch(2)!.id)).toEqual([]);
    expect(store.recentAlerts().map((a) => a.kind)).toContain("resign-blocked");

    const src2 = twoEpochs();
    const allowed = makeNode(src2, { resignAfterReorg: true });
    await allowed.node.tick();
    src2.setBlock(20, label("bh2/20"));
    src2.setFinalized(20);
    expect((await allowed.node.tick()).signed).toEqual([2]);
  });

  it("detects a changed settledBlockHash inside an epoch even when toBlock is unchanged", async () => {
    const src = twoEpochs();
    const { node, store } = makeNode(src);
    await node.tick();
    src.setBlock(7, label("bh2/7"));
    src.addRow(row(7, 2, {}, label("bh2/7")));
    const r = await node.tick();
    expect(r.reorgedFrom).toBe(1);
    expect(r.built).toEqual([1, 2]);
    expect(store.reorgedVersions(1)).toHaveLength(1);
    expect(store.reorgedVersions(2)).toHaveLength(1);
    expect(store.activeEpoch(1)!.msg.toBlockHash).toBe(label("bh/10"));
    expect(store.leaves(store.activeEpoch(1)!.id).find((l) => l.fields.settledBlock === "7")!.fields.settledBlockHash).toBe(label("bh2/7"));
  });

  it("with leaf checks off, only the pinned toBlockHash is re-checked", async () => {
    const src = twoEpochs();
    const { node } = makeNode(src, { checkLeafBlocks: false });
    await node.tick();
    src.setBlock(7, label("bh2/7"));
    expect((await node.tick()).reorgedFrom).toBeNull();
  });
});

describe("finality", () => {
  it("never includes rows above the finalized head and closes epochs only on finalized blocks", async () => {
    const src = chain(25, 14);
    src.addRow(row(5, 1));
    src.addRow(row(14, 2));
    src.addRow(row(15, 3));
    src.addRow(row(22, 4));
    const { node, store } = makeNode(src);
    expect((await node.tick()).built).toEqual([1, 2]);
    const e2 = store.activeEpoch(2)!;
    expect([e2.msg.fromBlock, e2.msg.toBlock, e2.msg.toBlockHash, e2.msg.count]).toEqual(["11", "14", label("bh/14"), "1"]);
    expect(store.countEvents()).toBe(2);

    src.setFinalized(25);
    expect((await node.tick()).built).toEqual([3, 4]);
    expect(store.activeEpoch(3)!.msg).toMatchObject({ fromBlock: "15", toBlock: "24", count: "2" });
    expect(store.activeEpoch(4)!.msg).toMatchObject({ fromBlock: "25", toBlock: "25", count: "0", root: `0x${"00".repeat(32)}` });
  });

  it("waits for epochMinBlocks finalized blocks before closing an epoch", async () => {
    const src = chain(30, 4);
    const { node, store } = makeNode(src, { epochMinBlocks: 5 });
    expect((await node.tick()).built).toEqual([]);
    src.setFinalized(5);
    expect((await node.tick()).built).toEqual([1]);
    expect(store.activeEpoch(1)!.msg.toBlock).toBe("5");
  });

  it("never pins a closing block whose hash the source cannot give; waits with one alert", async () => {
    const src = new MemorySource(GENESIS);
    src.setBlock(30, label("bh/30"));
    src.setFinalized(30);
    const { node, store } = makeNode(src);
    expect((await node.tick()).built).toEqual([]);
    expect((await node.tick()).built).toEqual([]);
    expect(store.recentAlerts().filter((a) => a.kind === "missing-hash")).toHaveLength(1);
    for (let b = 1; b <= 30; b++) src.setBlock(b, label(`bh/${b}`));
    expect((await node.tick()).built).toEqual([1, 2, 3]);
  });

  it("a finalized head that goes backwards builds nothing and raises an alert", async () => {
    const src = chain(30, 20);
    const { node, store } = makeNode(src);
    await node.tick();
    src.setFinalized(12);
    expect((await node.tick()).built).toEqual([]);
    expect(store.recentAlerts()[0]!.kind).toBe("finality-regression");
  });

  it("refuses a source on another genesis", async () => {
    const src = chain(10);
    const { node, store } = makeNode(src);
    await node.tick();
    src.setGenesis(label("other-genesis"));
    await expect(node.tick()).rejects.toSatisfy((e) => isReceiptRootError(e, "WrongGenesis"));
    expect(node.status.lastTickOk).toBe(false);
    expect(store.recentAlerts()[0]!.kind).toBe("wrong-genesis");
  });
});

describe("dedupe", () => {
  it("an exact repeat of an event (same channelId:settledBlock:eventIndex) is one leaf", async () => {
    const src = chain(10);
    src.addRow(row(4, 1));
    src.addRow(row(4, 1));
    src.addRow(row(4, 1, { eventIndex: 1, minerPaid: "5" }));
    const { node, store } = makeNode(src);
    await node.tick();
    const e = store.activeEpoch(1)!;
    expect(e.msg.count).toBe("2");
    expect(e.dropped.duplicate).toBe(1);
    expect(new Set(store.leaves(e.id).map((l) => l.eventKey))).toEqual(new Set([eventKey({ channelId: label("ch/1"), settledBlock: "4", eventIndex: "0" }), eventKey({ channelId: label("ch/1"), settledBlock: "4", eventIndex: "1" })]));
  });

  it("two different settlements under one event key fail closed", async () => {
    const src = chain(10);
    src.addRow(row(4, 1));
    src.addRow(row(4, 1, { minerPaid: "999" }));
    const { node, store } = makeNode(src);
    await expect(node.tick()).rejects.toSatisfy((e) => isReceiptRootError(e, "DEDUPE_CONFLICT"));
    expect(store.countActiveEpochs()).toBe(0);
    expect(store.countEvents()).toBe(0);
  });

  it("non-settlement rows are dropped; force_settled rows are kept", async () => {
    const src = chain(10);
    src.addRow(row(2, 1, { settlementEvent: undefined, settlementKind: "force_settled" }));
    src.addRow(row(3, 2, { settlementEvent: "computeChannel.Opened" }));
    src.addRow(row(4, 3, { settlementEvent: undefined, settlementKind: "opened" }));
    src.addRow(row(5, 4, { settlementEvent: "computeChannel.ForceSettled" }));
    const { node, store } = makeNode(src);
    await node.tick();
    const e = store.activeEpoch(1)!;
    expect(e.msg.count).toBe("2");
    expect(e.dropped.notSettled).toBe(2);
    expect(store.leaves(e.id).map((l) => l.kind)).toEqual(["force_settled", "force_settled"]);
    expect(store.leaves(e.id)[0]!.kind).toBe("force_settled");
  });
});

describe("persistence", () => {
  it("epochs, leaves and signatures survive a restart and numbering continues", async () => {
    const dir = mkdtempSync(join(tmpdir(), "flop-attester-"));
    try {
      const path = join(dir, "node.sqlite");
      const src = chain(30, 20);
      src.addRow(row(5, 1));
      const first = makeNode(src, {}, 1, new Store(path));
      await first.node.tick();
      const root1 = first.store.activeEpoch(1)!.msg.root;
      first.store.close();

      src.setFinalized(30);
      const second = makeNode(src, {}, 2, new Store(path));
      expect(second.store.activeEpoch(1)!.msg.root).toBe(root1);
      expect((await second.node.tick()).built).toEqual([3]);
      expect(second.node.signedRoot(second.store.activeEpoch(1)!).quorum).toBe(true);
      second.store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
