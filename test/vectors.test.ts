import { describe, expect, it } from "vitest";
import { type Hex, bytesToHex, utf8 } from "../src/bytes.js";
import { isReceiptRootError } from "../src/errors.js";
import { buildEpoch } from "../src/epoch/builder.js";
import type { RawSettlementRow } from "../src/flop/rows.js";
import { keccak256 } from "../src/hash/index.js";
import { decodeHookData, encodeHookData } from "../src/format/hookData.js";
import { JOB_ID_TAG, JOB_ID_TAG_STRING, jobIdOf } from "../src/format/jobId.js";
import { buildTree, proofFor, verifyRawProof } from "../src/format/merkle.js";
import { FlopReceiptRootModel } from "../src/format/receiptRoot.js";
import { ROOT_TYPEHASH, type RootMsg, digest712, domainSeparator } from "../src/format/rootmsg.js";
import { LEAF_TYPEHASH, encodeSettlement, leafOf, settlementFromJson, type Settlement, type SettlementJson } from "../src/format/settlement.js";
import { readJson, vectors } from "./helpers.js";

const v = vectors();
const named = (xs: any[]): [string, any][] => xs.map((x) => [x.name, x]);
const chainId = BigInt(v.format.domain.chainId);
const contract = v.format.domain.verifyingContract as Hex;
const msgOf = (m: Record<string, string>): RootMsg => ({
  genesis: m.genesis as Hex,
  epoch: BigInt(m.epoch!),
  fromBlock: BigInt(m.fromBlock!),
  toBlock: BigInt(m.toBlock!),
  toBlockHash: m.toBlockHash as Hex,
  count: BigInt(m.count!),
  root: m.root as Hex,
});

describe("InferenceFi IF-D8 v2 vectors: format", () => {
  it("type hashes, domain separator and jobId tag", () => {
    expect(LEAF_TYPEHASH).toBe(v.format.leafTypehash);
    expect(ROOT_TYPEHASH).toBe(v.format.rootTypehash);
    expect(domainSeparator(chainId, contract)).toBe(v.format.domain.separator);
    expect(JOB_ID_TAG).toBe(v.format.jobIdTag);
    expect(JOB_ID_TAG_STRING).toBe("FlopReceiptRoot.jobId.v1");
    expect(bytesToHex(keccak256(utf8(JOB_ID_TAG_STRING)))).toBe(v.jobIdCases.tag);
    expect(v.jobIdCases.tagString).toBe("FlopReceiptRoot.jobId.v1");
    expect(v.format.jobIdTagString).toBe("FlopReceiptRoot.jobId.v1");
  });

  it.each(named(v.leaves))("leaf %s: encoding and double hash", (_n, l: any) => {
    const s = settlementFromJson(l.settlement);
    expect(bytesToHex(encodeSettlement(s))).toBe(l.encoding);
    expect(leafOf(s)).toBe(l.leaf);
  });
});

describe("InferenceFi IF-D8 v2 vectors: trees", () => {
  it.each(named(v.trees))("tree %s: leaves, sorted leaves, root and proofs", (_n, t: any) => {
    const leaves = t.settlements.map((s: SettlementJson) => leafOf(settlementFromJson(s)));
    expect(leaves).toEqual(t.leaves);
    const tree = buildTree(leaves);
    expect(tree.layers[0]).toEqual(t.sortedLeaves);
    expect(tree.root).toBe(t.root);
    expect(leaves.map((l: Hex) => proofFor(tree, l))).toEqual(t.proofs);
  });

  it.each(named(v.trees))("tree %s: the node's epoch builder yields the same root", (_n, t: any) => {
    const rows: RawSettlementRow[] = t.settlements.map((s: SettlementJson) => ({ ...s, settlementKind: "settled" }));
    const blocks = rows.map((r) => Number(r.settledBlock));
    const genesis = t.settlements[0].genesis as Hex;
    const b = buildEpoch({ rows, genesis, epoch: 1, fromBlock: Math.min(...blocks), to: { number: Math.max(...blocks), hash: `0x${"11".repeat(32)}` } });
    expect(b.msg.root).toBe(t.root);
    expect(b.msg.count).toBe(String(t.settlements.length));
    for (const it of b.items) expect(it.proof).toEqual(t.proofs[t.leaves.indexOf(it.leaf)]);
  });
});

describe("InferenceFi IF-D8 v2 vectors: proofs and verify", () => {
  it.each(named(v.proofCases.cases))("proof case %s", (_n, c: any) => {
    expect(verifyRawProof(c.root, c.leaf, c.proof)).toBe(c.expect);
  });

  it.each(named(v.verifyCases))("verify case %s (digest and contract-model verify)", (_n, c: any) => {
    const m = msgOf(c.msg);
    expect(digest712(m, chainId, contract)).toBe(c.digest);
    const model = new FlopReceiptRootModel({ genesis: m.genesis, startBlock: m.fromBlock, chainId, verifyingContract: contract });
    model.submit(m, true);
    expect(model.verify(BigInt(c.epoch), settlementFromJson(c.settlement), c.proof)).toBe(c.expect);
  });
});

describe("InferenceFi IF-D8 v2 vectors: hookData and event-key jobId", () => {
  it("canonical hookData round-trips", () => {
    const d = v.hookDataCases.decoded;
    const canonical = v.hookDataCases.cases.find((c: any) => c.expect === "OK").hex;
    const data = { epoch: BigInt(d.epoch), settlement: settlementFromJson(d.settlement), proof: d.proof };
    expect(encodeHookData(data)).toBe(canonical);
    expect(decodeHookData(canonical)).toEqual(data);
  });

  it.each(named(v.hookDataCases.cases.filter((c: any) => c.expect !== "OK")))("non-canonical hookData is refused: %s", (_n, c: any) => {
    let code: string | null = null;
    try {
      decodeHookData(c.hex);
    } catch (e) {
      if (isReceiptRootError(e)) code = e.code;
    }
    expect(code).toBe(c.expect);
  });

  it("base jobId and leaf", () => {
    const s = settlementFromJson(v.jobIdCases.base.settlement);
    expect(jobIdOf(s)).toBe(v.jobIdCases.base.jobId);
    expect(leafOf(s)).toBe(v.jobIdCases.base.leaf);
  });

  it.each(named(v.jobIdCases.cases))("jobId case %s", (_n, c: any) => {
    const a = settlementFromJson(c.a);
    const b = settlementFromJson(c.b);
    expect(jobIdOf(a)).toBe(c.jobIdA);
    expect(jobIdOf(b)).toBe(c.jobIdB);
    expect(leafOf(a)).toBe(c.leafA);
    expect(leafOf(b)).toBe(c.leafB);
    expect(jobIdOf(a) === jobIdOf(b)).toBe(c.expectEqual);
  });

  it("the epoch builder attaches the event-key jobId to each item", () => {
    const s = v.jobIdCases.base.settlement;
    const b = buildEpoch({ rows: [{ ...s, settlementKind: "force_settled" }], genesis: s.genesis, epoch: 1, fromBlock: Number(s.settledBlock), to: { number: Number(s.settledBlock), hash: s.settledBlockHash } });
    expect(b.items[0]!.jobId).toBe(v.jobIdCases.base.jobId);
    expect(b.items[0]!.leaf).toBe(v.jobIdCases.base.leaf);
    expect(b.items[0]!.kind).toBe("force_settled");
  });
});


const ZERO32 = ("0x" + "00".repeat(32)) as Hex;

/** Only the event-key fields matter for jobId; the rest of the leaf is dummy. */
function settlementForJobId(c: { genesis: string; channelId: string; settledBlock: string; eventIndex: string }): Settlement {
  return {
    genesis: c.genesis as Hex,
    channelId: c.channelId as Hex,
    settledBlock: BigInt(c.settledBlock),
    settledBlockHash: ZERO32,
    eventIndex: BigInt(c.eventIndex),
    agent: ZERO32,
    miner: ZERO32,
    modelHash: ZERO32,
    aggregateGn: 0n,
    minerPaid: 0n,
    burned: 0n,
    escrow: 0n,
  };
}

const upstreamJobIds = readJson<{ tagString: string; tag: Hex; encodedBytes: number; count: number; cases: { name: string; genesis: string; channelId: string; settledBlock: string; eventIndex: string; encoded: Hex; jobId: Hex }[] }>("upstream/jobid_vectors.json");

describe("upstream flop-receipt-root jobId vectors (19042c3)", () => {
  it("uses the normative FlopReceiptRoot.jobId.v1 tag", () => {
    expect(JOB_ID_TAG_STRING).toBe(upstreamJobIds.tagString);
    expect(JOB_ID_TAG).toBe(upstreamJobIds.tag);
    expect(JOB_ID_TAG).toBe("0x748fa4722b652359047a16941d7e978a83dcfab3a169bea48a5a663e7d31bd14");
    expect(upstreamJobIds.encodedBytes).toBe(160);
    expect(upstreamJobIds.cases.length).toBe(6);
    expect(upstreamJobIds.count).toBe(6);
  });

  it.each(upstreamJobIds.cases.map((c) => [c.name, c]))("jobId case %s", (_n, c: any) => {
    expect(jobIdOf(settlementForJobId(c))).toBe(c.jobId);
  });
});
