import type { Hex } from "../bytes.js";
import type { BlockRef } from "../epoch/builder.js";
import type { RawSettlementRow } from "../flop/rows.js";

/**
 * Where FLOP settlement events come from. Implementations must only report
 * what the chain they are pinned to says; the node checks the genesis on every
 * tick and refuses to build if it changes.
 */
export interface EventSource {
  readonly name: string;
  /** Genesis hash of the chain this source reads. */
  genesis(): Promise<Hex>;
  /** Latest finalized block. Nothing above it is ever put in an epoch. */
  finalizedHead(): Promise<BlockRef>;
  /** Canonical hash at a height, or null if the source cannot say. Used to pin and re-check epochs. */
  blockHash(n: number): Promise<Hex | null>;
  /** Settlement rows with settledBlock in [fromBlock, toBlock], any order, duplicates allowed. */
  settlements(fromBlock: number, toBlock: number): Promise<RawSettlementRow[]>;
  /** Replay sources reveal more history per tick; live sources omit this. */
  advance?(): void;
}

/** Minimal fetch signature so adapters can be tested without a network. */
export type FetchLike = (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal }) => Promise<{
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}>;
