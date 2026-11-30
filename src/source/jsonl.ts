import { readFileSync } from "node:fs";
import type { Hex } from "../bytes.js";
import { ErrorCode, fail } from "../errors.js";
import type { RawSettlementRow } from "../flop/rows.js";
import { MemorySource } from "./memory.js";

/**
 * One line of a replay file:
 *
 *   {"type":"genesis","hash":"0x…"}
 *   {"type":"block","number":123,"hash":"0x…"}          canonical hash; a later line for the same height is a reorg
 *   {"type":"settlement", …explorer row…}
 *   {"type":"finalized","number":123,"hash":"0x…"}
 *
 * Lines apply in order. `revealPerTick` > 0 replays the file gradually, that
 * many lines per `advance()`, to exercise the node the way a live chain would.
 */
export type ReplayRecord =
  | { type: "genesis"; hash: string }
  | { type: "block"; number: number; hash: string }
  | { type: "finalized"; number: number; hash?: string }
  | ({ type: "settlement" } & RawSettlementRow);

export function parseJsonl(text: string): ReplayRecord[] {
  const out: ReplayRecord[] = [];
  for (const [i, line] of text.split("\n").entries()) {
    const t = line.trim();
    if (t === "" || t.startsWith("//")) continue;
    let rec: unknown;
    try {
      rec = JSON.parse(t);
    } catch {
      fail(ErrorCode.SOURCE, `replay line ${i + 1} is not JSON`);
    }
    const type = (rec as { type?: unknown })?.type;
    if (type !== "genesis" && type !== "block" && type !== "finalized" && type !== "settlement") {
      fail(ErrorCode.SOURCE, `replay line ${i + 1}: unknown type ${String(type)}`);
    }
    out.push(rec as ReplayRecord);
  }
  return out;
}

export class ReplaySource extends MemorySource {
  readonly #records: ReplayRecord[];
  readonly #perTick: number;
  #applied = 0;

  constructor(records: ReplayRecord[], { revealPerTick = 0, name = "replay" }: { revealPerTick?: number; name?: string } = {}) {
    const g = records.find((r) => r.type === "genesis");
    if (g === undefined) fail(ErrorCode.SOURCE, "replay has no genesis record");
    super(g.hash.toLowerCase() as Hex, name);
    this.#records = records;
    this.#perTick = revealPerTick;
    if (revealPerTick <= 0) this.#apply(records.length);
  }

  static fromFile(path: string, opts?: { revealPerTick?: number }): ReplaySource {
    return new ReplaySource(parseJsonl(readFileSync(path, "utf8")), { ...opts, name: `replay:${path.split("/").pop()}` });
  }

  get remaining(): number {
    return this.#records.length - this.#applied;
  }

  advance(): void {
    if (this.#perTick > 0) this.#apply(this.#perTick);
  }

  #apply(n: number): void {
    const end = Math.min(this.#records.length, this.#applied + n);
    for (; this.#applied < end; this.#applied++) {
      const r = this.#records[this.#applied]!;
      if (r.type === "genesis") this.setGenesis(r.hash.toLowerCase() as Hex);
      else if (r.type === "block") this.setBlock(r.number, r.hash);
      else if (r.type === "finalized") this.setFinalized(r.number, r.hash);
      else {
        const { type: _type, ...row } = r;
        this.addRow(row as RawSettlementRow);
      }
    }
  }
}

/**
 * Turn an explorer capture (`{ data: rows }` plus a `/api/health` body, as
 * upstream's test fixtures store them) into replay records: genesis, the rows
 * oldest-first, then the finalized head. With `finalizeEvery` = k, a
 * finalized marker also follows roughly every k rows, placed only after the
 * last row of a block so no block is finalized before all its rows are seen.
 */
export function captureToRecords(
  capture: { data: RawSettlementRow[] },
  health: { writer: { genesis: string; sourceFinalizedHead: number; sourceFinalizedHash: string } },
  { finalizeEvery = 0 }: { finalizeEvery?: number } = {},
): ReplayRecord[] {
  const rows = [...capture.data].sort((a, b) => Number(a.settledBlock) - Number(b.settledBlock));
  const out: ReplayRecord[] = [{ type: "genesis", hash: health.writer.genesis }];
  let sinceMark = 0;
  rows.forEach((r, i) => {
    out.push({ type: "settlement", ...r });
    sinceMark++;
    const next = rows[i + 1];
    if (finalizeEvery > 0 && sinceMark >= finalizeEvery && next !== undefined && Number(next.settledBlock) > Number(r.settledBlock)) {
      out.push({ type: "finalized", number: Number(r.settledBlock), hash: String(r.settledBlockHash) });
      sinceMark = 0;
    }
  });
  out.push({ type: "finalized", number: health.writer.sourceFinalizedHead, hash: health.writer.sourceFinalizedHash });
  return out;
}
