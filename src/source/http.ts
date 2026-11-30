import { type Hex, isHex } from "../bytes.js";
import type { BlockRef } from "../epoch/builder.js";
import { ErrorCode, fail } from "../errors.js";
import type { RawSettlementRow } from "../flop/rows.js";
import type { EventSource, FetchLike } from "./types.js";

const HEADERS = { accept: "application/json", "user-agent": "flop-attester-node" };
const TIMEOUT_MS = 30_000;

/** Only https, or plain http to a loopback host. Every URL comes from configuration; none is built in. */
export function checkUrl(url: string, what: string): string {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    fail(ErrorCode.CONFIG, `${what} is not a URL`);
  }
  const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(u.hostname);
  if (u.protocol !== "https:" && !(u.protocol === "http:" && loopback)) fail(ErrorCode.CONFIG, `${what} must be https (or http on loopback)`);
  if (u.username || u.password) fail(ErrorCode.CONFIG, `${what} must not embed credentials`);
  return url.replace(/\/+$/, "");
}

const lcHash = (v: unknown, what: string): Hex => {
  const s = String(v ?? "").toLowerCase();
  if (!isHex(s, 32)) fail(ErrorCode.SOURCE, `${what} is not a 32-byte hash`);
  return s;
};

/** JSON-RPC over HTTP to a Substrate node: genesis, finality and canonical hashes. */
export class SubstrateRpcClient {
  readonly #url: string;
  readonly #fetch: FetchLike;
  #id = 0;

  constructor(url: string, fetchImpl: FetchLike = globalThis.fetch as unknown as FetchLike) {
    this.#url = checkUrl(url, "rpc url");
    this.#fetch = fetchImpl;
  }

  async call(method: string, params: unknown[]): Promise<unknown> {
    const r = await this.#fetch(this.#url, {
      method: "POST",
      headers: { ...HEADERS, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++this.#id, method, params }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!r.ok) fail(ErrorCode.SOURCE, `rpc ${method}: HTTP ${r.status}`);
    const j = (await r.json()) as { result?: unknown; error?: { message?: string } };
    if (j?.error) fail(ErrorCode.SOURCE, `rpc ${method}: ${j.error.message ?? "error"}`);
    return j.result;
  }

  async genesis(): Promise<Hex> {
    return lcHash(await this.call("chain_getBlockHash", [0]), "rpc genesis");
  }

  async blockHash(n: number): Promise<Hex | null> {
    const h = await this.call("chain_getBlockHash", [n]);
    return h === null ? null : lcHash(h, `rpc hash at ${n}`);
  }

  async finalizedHead(): Promise<BlockRef> {
    const hash = lcHash(await this.call("chain_getFinalizedHead", []), "rpc finalized head");
    const header = (await this.call("chain_getHeader", [hash])) as { number?: unknown } | null;
    const raw = header?.number;
    const number = typeof raw === "string" && /^0x[0-9a-f]+$/i.test(raw) ? Number.parseInt(raw, 16) : typeof raw === "number" ? raw : NaN;
    if (!Number.isSafeInteger(number)) fail(ErrorCode.SOURCE, "rpc finalized header has no number");
    return { number, hash };
  }
}

/**
 * Adapter for an explorer-style FLOP indexer: `/api/health` (writer genesis,
 * finalized head, indexed head), `/api/blocks/:n` and newest-first paged
 * `/api/settlement-prices`. Refuses to report a finalized head the indexer has
 * not indexed up to, so an epoch can never silently miss settlements.
 */
export class ExplorerIndexerSource implements EventSource {
  readonly name: string;
  readonly #base: string;
  readonly #fetch: FetchLike;
  readonly #pageSize: number;
  readonly #maxRows: number;

  constructor(baseUrl: string, { fetchImpl = globalThis.fetch as unknown as FetchLike, pageSize = 100, maxRows = 50_000 }: { fetchImpl?: FetchLike; pageSize?: number; maxRows?: number } = {}) {
    this.#base = checkUrl(baseUrl, "indexer url");
    this.#fetch = fetchImpl;
    this.#pageSize = pageSize;
    this.#maxRows = maxRows;
    this.name = "explorer-indexer";
  }

  async #get(path: string): Promise<unknown> {
    const r = await this.#fetch(`${this.#base}${path}`, { headers: HEADERS, signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!r.ok) fail(ErrorCode.SOURCE, `indexer ${path.split("?")[0]}: HTTP ${r.status}`);
    return r.json();
  }

  async #writer(): Promise<{ genesis: Hex; head: BlockRef }> {
    const h = (await this.#get("/api/health")) as { writer?: Record<string, unknown> };
    const w = h?.writer ?? {};
    const head = Number(w.sourceFinalizedHead);
    const indexed = Number(w.indexedHead);
    if (!Number.isSafeInteger(head)) fail(ErrorCode.SOURCE, "indexer health has no finalized head");
    if (!Number.isSafeInteger(indexed) || indexed < head) fail(ErrorCode.SOURCE, `indexer indexed head ${String(w.indexedHead)} is behind finalized ${head}`);
    return { genesis: lcHash(w.genesis, "indexer genesis"), head: { number: head, hash: lcHash(w.sourceFinalizedHash, "indexer finalized hash") } };
  }

  async genesis(): Promise<Hex> {
    return (await this.#writer()).genesis;
  }

  async finalizedHead(): Promise<BlockRef> {
    return (await this.#writer()).head;
  }

  async blockHash(n: number): Promise<Hex | null> {
    const b = (await this.#get(`/api/blocks/${n}`)) as { number?: unknown; hash?: unknown };
    if (Number(b?.number) !== n) return null;
    return lcHash(b.hash, `indexer hash at ${n}`);
  }

  async settlements(fromBlock: number, toBlock: number): Promise<RawSettlementRow[]> {
    const out: RawSettlementRow[] = [];
    for (let offset = 0; ; ) {
      const j = (await this.#get(`/api/settlement-prices?limit=${this.#pageSize}&offset=${offset}`)) as { data?: unknown; pagination?: { hasMore?: boolean } };
      if (!Array.isArray(j?.data)) fail(ErrorCode.SOURCE, "settlement-prices: no data array");
      const rows = j.data as RawSettlementRow[];
      if (rows.length === 0) return out;
      offset += rows.length;
      for (const r of rows) {
        const n = Number(r.settledBlock);
        if (n < fromBlock) return out;
        if (n <= toBlock) out.push(r);
        if (out.length > this.#maxRows) fail(ErrorCode.SOURCE, `more than ${this.#maxRows} settlements in ${fromBlock}..${toBlock}`);
      }
      if (!j.pagination?.hasMore) return out;
    }
  }
}

/**
 * Rows from an indexer, finality and hashes from the chain's own RPC. Both
 * must report the same genesis; the finalized head is the lower of the two;
 * every row's settledBlockHash must be the chain's canonical hash.
 */
export class CompositeSource implements EventSource {
  readonly name: string;

  constructor(
    readonly rows: EventSource,
    readonly chain: Pick<EventSource, "genesis" | "finalizedHead" | "blockHash">,
  ) {
    this.name = `${rows.name}+rpc`;
  }

  async genesis(): Promise<Hex> {
    const [a, b] = await Promise.all([this.rows.genesis(), this.chain.genesis()]);
    if (a !== b) fail(ErrorCode.SOURCE, `indexer genesis ${a} differs from rpc genesis ${b}`);
    return a;
  }

  async finalizedHead(): Promise<BlockRef> {
    const [idx, rpc] = await Promise.all([this.rows.finalizedHead(), this.chain.finalizedHead()]);
    if (idx.number <= rpc.number) {
      const h = await this.chain.blockHash(idx.number);
      if (h !== idx.hash) fail(ErrorCode.SOURCE, `indexer finalized ${idx.number} hash ${idx.hash} is not canonical (${String(h)})`);
      return idx;
    }
    return rpc;
  }

  blockHash(n: number): Promise<Hex | null> {
    return this.chain.blockHash(n);
  }

  async settlements(fromBlock: number, toBlock: number): Promise<RawSettlementRow[]> {
    const rows = await this.rows.settlements(fromBlock, toBlock);
    const hashes = new Map<number, Hex | null>();
    for (const r of rows) {
      const n = Number(r.settledBlock);
      if (!hashes.has(n)) hashes.set(n, await this.chain.blockHash(n));
      const h = hashes.get(n);
      if (h !== String(r.settledBlockHash).toLowerCase()) {
        fail(ErrorCode.SOURCE, `row ${String(r.channelId)}@${n}: indexer hash ${String(r.settledBlockHash)} is not canonical (${String(h)})`);
      }
    }
    return rows;
  }
}
