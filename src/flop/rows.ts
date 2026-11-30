import { type Hex, isHex } from "../bytes.js";
import { ErrorCode, fail } from "../errors.js";
import { type Settlement, type SettlementJson, settlementFromJson } from "../format/settlement.js";
import { ss58ToPubkey } from "./ss58.js";

/**
 * A settlement row as a FLOP indexer reports it. Explorer rows carry SS58
 * accounts and decimal amounts; normalized rows may carry 32-byte hex keys.
 * Extra fields are ignored.
 */
export interface RawSettlementRow {
  readonly channelId: string;
  readonly settledBlock: number | string;
  readonly settledBlockHash: string;
  readonly eventIndex: number | string;
  readonly agent: string;
  readonly miner: string;
  readonly modelHash: string;
  readonly aggregateGn: string | number;
  readonly minerPaid: string | number;
  readonly burned: string | number;
  readonly escrow: string | number;
  readonly genesis?: string;
  /** e.g. `computeChannel.Settled`; upstream keeps every `computeChannel.*` settlement row. */
  readonly settlementEvent?: string;
  /** e.g. `settled` or `force_settled`. */
  readonly settlementKind?: string;
  readonly [extra: string]: unknown;
}

export type SettlementKind = "settled" | "force_settled";

const KINDS: ReadonlySet<string> = new Set(["settled", "force_settled"]);

const SETTLED_EVENT = /^computeChannel\.(Settled|ForceSettled|Force_?settled)$/i;

/**
 * True only for a Settled or force_settled event row. Upstream's builder keeps
 * any `computeChannel.*` row from its settlements feed; this is stricter, and
 * identical on every row that feed returns.
 */
export function isSettlementRow(r: RawSettlementRow): boolean {
  if (typeof r.settlementEvent === "string") return SETTLED_EVENT.test(r.settlementEvent);
  return typeof r.settlementKind === "string" && KINDS.has(r.settlementKind);
}

export function kindOf(r: RawSettlementRow): SettlementKind {
  if (r.settlementKind === "force_settled" || /force/i.test(r.settlementEvent ?? "")) return "force_settled";
  return "settled";
}

const account = (v: unknown, field: string): string => {
  if (typeof v !== "string") fail(ErrorCode.INVALID_INPUT, `${field} missing`);
  const lc = v.toLowerCase();
  return isHex(lc, 32) ? lc : ss58ToPubkey(v);
};

const present = (r: RawSettlementRow, k: string): unknown => {
  const v = r[k];
  if (v === undefined || v === null) fail(ErrorCode.INVALID_INPUT, `settlement ${String(r.channelId ?? "?")} missing ${k}`);
  return v;
};

/** Row to the 12 leaf fields under a pinned genesis. Nothing defaults to zero; a row naming another genesis is refused. */
export function rowToSettlementJson(r: RawSettlementRow, genesis: Hex): SettlementJson {
  if (r.genesis !== undefined && String(r.genesis).toLowerCase() !== genesis) {
    fail(ErrorCode.INVALID_INPUT, `row for genesis ${String(r.genesis)}, pinned ${genesis}`);
  }
  const s = (k: string) => String(present(r, k));
  return {
    genesis,
    channelId: s("channelId").toLowerCase(),
    settledBlock: s("settledBlock"),
    settledBlockHash: s("settledBlockHash").toLowerCase(),
    eventIndex: s("eventIndex"),
    agent: account(present(r, "agent"), "agent"),
    miner: account(present(r, "miner"), "miner"),
    modelHash: s("modelHash").toLowerCase(),
    aggregateGn: s("aggregateGn"),
    minerPaid: s("minerPaid"),
    burned: s("burned"),
    escrow: s("escrow"),
  };
}

export function rowToSettlement(r: RawSettlementRow, genesis: Hex): Settlement {
  return settlementFromJson(rowToSettlementJson(r, genesis));
}

/** The dedupe key: one leaf per (channel, block, event index). */
export const eventKey = (s: { channelId: string; settledBlock: bigint | string; eventIndex: bigint | string }): string =>
  `${s.channelId}:${String(s.settledBlock)}:${String(s.eventIndex)}`;
