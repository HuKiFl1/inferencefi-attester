import { type Hex, isHex } from "../bytes.js";
import type { BlockRef } from "../epoch/builder.js";
import { ErrorCode, fail } from "../errors.js";
import type { RawSettlementRow } from "../flop/rows.js";
import type { EventSource } from "./types.js";

/**
 * In-memory chain view: canonical block hashes, a finalized head and
 * settlement rows. Rows whose settledBlockHash is not the canonical hash at
 * their height are treated as orphaned and not returned, so overwriting a
 * block hash models a reorg.
 */
export class MemorySource implements EventSource {
  readonly name: string;
  #genesis: Hex;
  #finalized: BlockRef | null = null;
  readonly #hashes = new Map<number, Hex>();
  readonly #rows: RawSettlementRow[] = [];

  constructor(genesis: Hex, name = "memory") {
    if (!isHex(genesis, 32)) fail(ErrorCode.CONFIG, "genesis must be 32-byte lowercase hex");
    this.#genesis = genesis;
    this.name = name;
  }

  setGenesis(g: Hex): void {
    this.#genesis = g;
  }

  setBlock(number: number, hash: string): void {
    this.#hashes.set(number, hash.toLowerCase() as Hex);
  }

  setFinalized(number: number, hash?: string): void {
    const h = (hash ?? this.#hashes.get(number))?.toLowerCase() as Hex | undefined;
    if (h === undefined) fail(ErrorCode.SOURCE, `no hash known for finalized block ${number}`);
    this.#hashes.set(number, h);
    this.#finalized = { number, hash: h };
  }

  addRow(row: RawSettlementRow): void {
    this.#rows.push(row);
    const n = Number(row.settledBlock);
    if (!this.#hashes.has(n)) this.#hashes.set(n, String(row.settledBlockHash).toLowerCase() as Hex);
  }

  async genesis(): Promise<Hex> {
    return this.#genesis;
  }

  async finalizedHead(): Promise<BlockRef> {
    if (this.#finalized === null) fail(ErrorCode.SOURCE, `${this.name}: no finalized head yet`);
    return this.#finalized;
  }

  async blockHash(n: number): Promise<Hex | null> {
    return this.#hashes.get(n) ?? null;
  }

  async settlements(fromBlock: number, toBlock: number): Promise<RawSettlementRow[]> {
    return this.#rows.filter((r) => {
      const n = Number(r.settledBlock);
      if (n < fromBlock || n > toBlock) return false;
      const canonical = this.#hashes.get(n);
      return canonical === undefined || canonical === String(r.settledBlockHash).toLowerCase();
    });
  }
}
