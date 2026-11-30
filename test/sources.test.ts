import { describe, expect, it } from "vitest";
import type { Hex } from "../src/bytes.js";
import { isReceiptRootError } from "../src/errors.js";
import { ss58ToPubkey } from "../src/flop/ss58.js";
import { CompositeSource, ExplorerIndexerSource, SubstrateRpcClient, checkUrl } from "../src/source/http.js";
import { ReplaySource, captureToRecords, parseJsonl } from "../src/source/jsonl.js";
import type { FetchLike } from "../src/source/types.js";
import { DEVNET_GENESIS, chain, label, makeNode, row, upstreamEpoch, upstreamHealth, upstreamRows } from "./helpers.js";

const BASE = "https://indexer.test.invalid";
const RPC = "https://rpc.test.invalid";

/** A fake explorer + Substrate RPC over upstream's captured rows. */
function fakeNet({ indexedHead, rpcHashes = {} }: { indexedHead?: number; rpcHashes?: Record<number, string> } = {}) {
  const h = upstreamHealth();
  const rows = upstreamRows().data;
  const calls: string[] = [];
  const json = (body: unknown, ok = true) => ({ ok, status: ok ? 200 : 404, json: async () => body });
  const fetchImpl: FetchLike = async (url, init) => {
    calls.push(url);
    if (url === RPC) {
      const { method, params } = JSON.parse(init!.body!);
      const hashAt = (n: number) => rpcHashes[n] ?? (n === 0 ? h.writer.genesis : n === h.writer.sourceFinalizedHead ? h.writer.sourceFinalizedHash : rows.find((r) => Number(r.settledBlock) === n)?.settledBlockHash ?? null);
      if (method === "chain_getBlockHash") return json({ result: hashAt(params[0]) });
      if (method === "chain_getFinalizedHead") return json({ result: h.writer.sourceFinalizedHash });
      if (method === "chain_getHeader") return json({ result: { number: `0x${(h.writer.sourceFinalizedHead + 3).toString(16)}` } });
      return json({ error: { message: "unknown method" } });
    }
    const u = new URL(url);
    if (u.pathname === "/api/health") return json({ writer: { ...h.writer, indexedHead: indexedHead ?? h.writer.indexedHead } });
    if (u.pathname.startsWith("/api/blocks/")) {
      const n = Number(u.pathname.split("/").pop());
      const hash = n === h.writer.sourceFinalizedHead ? h.writer.sourceFinalizedHash : rows.find((r) => Number(r.settledBlock) === n)?.settledBlockHash;
      return hash ? json({ number: n, hash }) : json({}, false);
    }
    if (u.pathname === "/api/settlement-prices") {
      const limit = Number(u.searchParams.get("limit"));
      const offset = Number(u.searchParams.get("offset"));
      const page = rows.slice(offset, offset + limit);
      return json({ data: page, pagination: { hasMore: offset + limit < rows.length } });
    }
    return json({}, false);
  };
  return { fetchImpl, calls };
}

describe("explorer indexer adapter", () => {
  it("reads genesis, the finalized head and paged rows newest-first down to fromBlock", async () => {
    const { fetchImpl, calls } = fakeNet();
    const src = new ExplorerIndexerSource(BASE, { fetchImpl, pageSize: 30 });
    expect(await src.genesis()).toBe(DEVNET_GENESIS);
    expect(await src.finalizedHead()).toEqual({ number: 4552514, hash: upstreamHealth().writer.sourceFinalizedHash });
    const rows = await src.settlements(4548551, 4552514);
    expect(rows).toHaveLength(99);
    expect(calls.filter((c) => c.includes("settlement-prices"))).toHaveLength(4);
    expect(calls.every((c) => c.startsWith(BASE))).toBe(true);
  });

  it("refuses a finalized head the indexer has not caught up to", async () => {
    const { fetchImpl } = fakeNet({ indexedHead: 4552000 });
    await expect(new ExplorerIndexerSource(BASE, { fetchImpl }).finalizedHead()).rejects.toThrow(/behind finalized/);
  });

  it("end to end with a node: indexer rows + RPC finality reproduce upstream's epoch", async () => {
    const { fetchImpl } = fakeNet();
    const src = new CompositeSource(new ExplorerIndexerSource(BASE, { fetchImpl }), new SubstrateRpcClient(RPC, fetchImpl));
    const { node, store } = makeNode(src, { genesis: DEVNET_GENESIS, startBlock: 4548551, epochMaxBlocks: 1_000_000 });
    expect((await node.tick()).built).toEqual([1]);
    expect(store.activeEpoch(1)!.msg).toEqual(upstreamEpoch().msg);
  });

  it("the composite source refuses rows whose block hash the chain does not agree with", async () => {
    const someRow = upstreamRows().data[5]!;
    const { fetchImpl } = fakeNet({ rpcHashes: { [Number(someRow.settledBlock)]: label("forked") } });
    const src = new CompositeSource(new ExplorerIndexerSource(BASE, { fetchImpl }), new SubstrateRpcClient(RPC, fetchImpl));
    await expect(src.settlements(4548551, 4552514)).rejects.toThrow(/not canonical/);
  });

  it("the composite source refuses an RPC on another genesis", async () => {
    const { fetchImpl } = fakeNet({ rpcHashes: { 0: label("other") } });
    const src = new CompositeSource(new ExplorerIndexerSource(BASE, { fetchImpl }), new SubstrateRpcClient(RPC, fetchImpl));
    await expect(src.genesis()).rejects.toThrow(/differs/);
  });

  it("only https or loopback http URLs, with no embedded credentials", () => {
    expect(checkUrl("https://x.example/", "u")).toBe("https://x.example");
    expect(checkUrl("http://127.0.0.1:9944", "u")).toBe("http://127.0.0.1:9944");
    for (const bad of ["http://x.example", "https://user:pw@x.example", "ftp://x", "nope"]) {
      expect(() => checkUrl(bad, "u")).toThrow(/CONFIG/);
    }
  });
});

describe("replay source", () => {
  it("parses JSONL, skips comments and blank lines, and rejects unknown records", () => {
    expect(parseJsonl(`// c\n\n{"type":"genesis","hash":"${label("g")}"}\n`)).toHaveLength(1);
    expect(() => parseJsonl(`{"type":"nope"}`)).toThrow(/unknown type/);
    expect(() => parseJsonl(`{oops`)).toThrow(/not JSON/);
  });

  it("a later block record for a height is a reorg: rows on the old hash disappear", async () => {
    const g = label("g");
    const lines = [
      { type: "genesis", hash: g },
      { type: "settlement", ...row(3, 1) },
      { type: "finalized", number: 3, hash: label("bh/3") },
      { type: "block", number: 3, hash: label("bh2/3") },
    ].map((r) => JSON.stringify(r));
    const src = new ReplaySource(parseJsonl(lines.join("\n")), { revealPerTick: 3 });
    src.advance();
    expect(await src.settlements(1, 3)).toHaveLength(1);
    src.advance();
    expect(await src.settlements(1, 3)).toHaveLength(0);
    expect(src.remaining).toBe(0);
  });

  it("gradual replay closes several epochs as the finalized head advances", async () => {
    const src = new ReplaySource(captureToRecords(upstreamRows(), upstreamHealth(), { finalizeEvery: 25 }), { revealPerTick: 30 });
    const { node, store } = makeNode(src, { genesis: DEVNET_GENESIS, startBlock: 4548551, epochMaxBlocks: 1_000_000 });
    while (src.remaining > 0) await node.tick().catch(() => undefined);
    await node.tick();
    expect(store.countActiveEpochs()).toBeGreaterThan(2);
    const total = store.listActiveEpochs(100, 0).reduce((n, e) => n + Number(e.msg.count), 0);
    expect(total).toBe(99);
  });
});

describe("SS58", () => {
  it("decodes explorer accounts to the fixture's 32-byte keys and rejects a bad checksum", () => {
    const r = upstreamRows().data.find((x) => Number(x.settledBlock) === 4552474)!;
    const item = upstreamEpoch().items.find((i) => i.fields.channelId === r.channelId)!;
    expect(ss58ToPubkey(r.agent)).toBe(item.fields.agent as Hex);
    expect(ss58ToPubkey(r.miner)).toBe(item.fields.miner as Hex);
    const bad = r.agent.slice(0, -1) + (r.agent.endsWith("S") ? "T" : "S");
    let err: unknown = null;
    try {
      ss58ToPubkey(bad);
    } catch (e) {
      err = e;
    }
    expect(isReceiptRootError(err, "INVALID_INPUT")).toBe(true);
  });
});

describe("memory source", () => {
  it("returns only rows in range and on the canonical chain", async () => {
    const src = chain(10);
    src.addRow(row(2, 1));
    src.addRow(row(2, 2, {}, label("stale")));
    src.addRow(row(9, 3));
    expect(await src.settlements(1, 5)).toHaveLength(1);
  });
});
