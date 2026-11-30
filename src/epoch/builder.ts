import { type Hex, ZERO32 } from "../bytes.js";
import { ErrorCode, fail } from "../errors.js";
import { jobIdOf } from "../format/jobId.js";
import { buildTree, proofFor } from "../format/merkle.js";
import type { RootMsg } from "../format/rootmsg.js";
import { type Settlement, type SettlementJson, leafOf, settlementFromJson } from "../format/settlement.js";
import { type RawSettlementRow, eventKey, isSettlementRow, kindOf, rowToSettlementJson, type SettlementKind } from "../flop/rows.js";

export interface BlockRef {
  readonly number: number;
  readonly hash: Hex;
}

/** The signed message in upstream's JSON form: every integer as a decimal string. */
export interface RootMsgJson {
  readonly genesis: Hex;
  readonly epoch: string;
  readonly fromBlock: string;
  readonly toBlock: string;
  readonly toBlockHash: Hex;
  readonly count: string;
  readonly root: Hex;
}

export interface EpochItem {
  readonly fields: SettlementJson;
  readonly leaf: Hex;
  readonly proof: Hex[];
  readonly jobId: Hex;
  readonly eventKey: string;
  readonly kind: SettlementKind;
}

export interface Dropped {
  /** Rows above the epoch's closing (finalized) block. */
  notFinal: number;
  beforeFrom: number;
  notSettled: number;
  /** Exact repeats of an event already in the epoch. */
  duplicate: number;
}

export interface BuiltEpoch {
  readonly msg: RootMsgJson;
  readonly items: EpochItem[];
  readonly dropped: Dropped;
  readonly totals: { minerPaid: string; aggregateGn: string };
}

export interface BuildInput {
  readonly rows: readonly RawSettlementRow[];
  readonly genesis: Hex;
  readonly epoch: number | bigint;
  readonly fromBlock: number;
  /** The epoch's closing block. It must be finalized; its hash is pinned in the signed message. */
  readonly to: BlockRef;
}

export const msgFromJson = (m: RootMsgJson): RootMsg => ({
  genesis: m.genesis,
  epoch: BigInt(m.epoch),
  fromBlock: BigInt(m.fromBlock),
  toBlock: BigInt(m.toBlock),
  toBlockHash: m.toBlockHash,
  count: BigInt(m.count),
  root: m.root,
});

const cmpSettlement = (a: Settlement, b: Settlement): number =>
  a.settledBlock !== b.settledBlock
    ? (a.settledBlock < b.settledBlock ? -1 : 1)
    : a.channelId !== b.channelId
      ? (a.channelId < b.channelId ? -1 : 1)
      : Number(a.eventIndex - b.eventIndex);

/**
 * Deterministic epoch build, byte-compatible with flop-receipt-root v0.3.2's
 * `buildEpoch`: keep Settled / force_settled rows inside [fromBlock, to],
 * one leaf per (channelId, settledBlock, eventIndex), sorted-pair tree over
 * the leaf hashes. Items are ordered as upstream orders them (block, then
 * channel), with event index as a final tie-break so input order never
 * matters. Unlike upstream, two different rows for one event key are refused
 * instead of last-one-wins, and an empty range yields count 0 and the zero
 * root, which the contract accepts.
 */
export function buildEpoch(input: BuildInput): BuiltEpoch {
  const { genesis, fromBlock, to } = input;
  if (!Number.isSafeInteger(fromBlock) || !Number.isSafeInteger(to.number) || to.number < fromBlock) {
    fail(ErrorCode.BadRange, `${fromBlock}..${to.number}`);
  }
  const dropped: Dropped = { notFinal: 0, beforeFrom: 0, notSettled: 0, duplicate: 0 };
  const byKey = new Map<string, { s: Settlement; json: SettlementJson; leaf: Hex; kind: SettlementKind }>();
  for (const r of input.rows) {
    if (!isSettlementRow(r)) {
      dropped.notSettled++;
      continue;
    }
    const block = Number(r.settledBlock);
    if (block > to.number) {
      dropped.notFinal++;
      continue;
    }
    if (block < fromBlock) {
      dropped.beforeFrom++;
      continue;
    }
    const json = rowToSettlementJson(r, genesis);
    const s = settlementFromJson(json);
    const leaf = leafOf(s);
    const key = eventKey(s);
    const prev = byKey.get(key);
    if (prev !== undefined) {
      if (prev.leaf !== leaf) fail(ErrorCode.DEDUPE_CONFLICT, `two different settlements for event ${key}`);
      dropped.duplicate++;
      continue;
    }
    byKey.set(key, { s, json, leaf, kind: kindOf(r) });
  }

  const entries = [...byKey.values()].sort((a, b) => cmpSettlement(a.s, b.s));
  const base = {
    genesis,
    epoch: String(input.epoch),
    fromBlock: String(fromBlock),
    toBlock: String(to.number),
    toBlockHash: to.hash.toLowerCase() as Hex,
  };
  if (entries.length === 0) {
    return { msg: { ...base, count: "0", root: ZERO32 }, items: [], dropped, totals: { minerPaid: "0", aggregateGn: "0" } };
  }
  const tree = buildTree(entries.map((e) => e.leaf));
  const items = entries.map((e) => ({
    fields: e.json,
    leaf: e.leaf,
    proof: proofFor(tree, e.leaf),
    jobId: jobIdOf(e.s),
    eventKey: eventKey(e.s),
    kind: e.kind,
  }));
  let minerPaid = 0n;
  let aggregateGn = 0n;
  for (const e of entries) {
    minerPaid += e.s.minerPaid;
    aggregateGn += e.s.aggregateGn;
  }
  return {
    msg: { ...base, count: String(entries.length), root: tree.root },
    items,
    dropped,
    totals: { minerPaid: String(minerPaid), aggregateGn: String(aggregateGn) },
  };
}
