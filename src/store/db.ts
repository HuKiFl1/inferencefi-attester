import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Hex } from "../bytes.js";
import type { BuiltEpoch, Dropped, EpochItem, RootMsgJson } from "../epoch/builder.js";
import { ErrorCode, fail } from "../errors.js";
import type { SettlementJson } from "../format/settlement.js";
import type { SettlementKind } from "../flop/rows.js";

const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS events (
  event_key TEXT PRIMARY KEY,
  settled_block INTEGER NOT NULL,
  settled_block_hash TEXT NOT NULL,
  kind TEXT NOT NULL,
  leaf TEXT NOT NULL,
  job_id TEXT NOT NULL,
  fields TEXT NOT NULL,
  first_seen INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS events_block ON events(settled_block);
CREATE TABLE IF NOT EXISTS epochs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  epoch INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('active', 'reorged')),
  genesis TEXT NOT NULL,
  from_block INTEGER NOT NULL,
  to_block INTEGER NOT NULL,
  to_block_hash TEXT NOT NULL,
  count INTEGER NOT NULL,
  root TEXT NOT NULL,
  digest TEXT NOT NULL,
  dropped TEXT NOT NULL,
  totals TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  reorged_at INTEGER,
  reorg_reason TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS epochs_one_active ON epochs(epoch) WHERE status = 'active';
CREATE TABLE IF NOT EXISTS leaves (
  epoch_id INTEGER NOT NULL REFERENCES epochs(id),
  position INTEGER NOT NULL,
  leaf TEXT NOT NULL,
  job_id TEXT NOT NULL,
  event_key TEXT NOT NULL,
  kind TEXT NOT NULL,
  fields TEXT NOT NULL,
  proof TEXT NOT NULL,
  PRIMARY KEY (epoch_id, leaf)
);
CREATE INDEX IF NOT EXISTS leaves_leaf ON leaves(leaf);
CREATE INDEX IF NOT EXISTS leaves_job ON leaves(job_id);
CREATE TABLE IF NOT EXISTS signatures (
  epoch_id INTEGER NOT NULL REFERENCES epochs(id),
  signer TEXT NOT NULL,
  signature TEXT NOT NULL,
  origin TEXT NOT NULL,
  received_at INTEGER NOT NULL,
  PRIMARY KEY (epoch_id, signer)
);
CREATE TABLE IF NOT EXISTS alerts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at INTEGER NOT NULL,
  kind TEXT NOT NULL,
  detail TEXT NOT NULL
);
`;

export interface EpochRow {
  readonly id: number;
  readonly epoch: number;
  readonly status: "active" | "reorged";
  readonly msg: RootMsgJson;
  readonly digest: Hex;
  readonly dropped: Dropped;
  readonly totals: { minerPaid: string; aggregateGn: string };
  readonly createdAt: number;
  readonly reorgedAt: number | null;
  readonly reorgReason: string | null;
}

export interface LeafRow {
  readonly epochId: number;
  readonly epoch: number;
  readonly position: number;
  readonly leaf: Hex;
  readonly jobId: Hex;
  readonly eventKey: string;
  readonly kind: SettlementKind;
  readonly fields: SettlementJson;
  readonly proof: Hex[];
}

export interface SignatureRow {
  readonly signer: Hex;
  readonly signature: Hex;
  readonly origin: string;
  readonly receivedAt: number;
}

export interface Alert {
  readonly id: number;
  readonly at: number;
  readonly kind: string;
  readonly detail: string;
}

type Row = Record<string, unknown>;

const toEpoch = (r: Row): EpochRow => ({
  id: Number(r.id),
  epoch: Number(r.epoch),
  status: r.status as EpochRow["status"],
  msg: {
    genesis: r.genesis as Hex,
    epoch: String(r.epoch),
    fromBlock: String(r.from_block),
    toBlock: String(r.to_block),
    toBlockHash: r.to_block_hash as Hex,
    count: String(r.count),
    root: r.root as Hex,
  },
  digest: r.digest as Hex,
  dropped: JSON.parse(String(r.dropped)) as Dropped,
  totals: JSON.parse(String(r.totals)) as EpochRow["totals"],
  createdAt: Number(r.created_at),
  reorgedAt: r.reorged_at === null ? null : Number(r.reorged_at),
  reorgReason: (r.reorg_reason as string | null) ?? null,
});

const toLeaf = (r: Row): LeafRow => ({
  epochId: Number(r.epoch_id),
  epoch: Number(r.epoch),
  position: Number(r.position),
  leaf: r.leaf as Hex,
  jobId: r.job_id as Hex,
  eventKey: String(r.event_key),
  kind: r.kind as SettlementKind,
  fields: JSON.parse(String(r.fields)) as SettlementJson,
  proof: JSON.parse(String(r.proof)) as Hex[],
});

/** SQLite persistence for events, epochs (with their reorged predecessors), leaves, signatures and alerts. */
export class Store {
  readonly db: DatabaseSync;

  constructor(path: string) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec(SCHEMA);
  }

  close(): void {
    this.db.close();
  }

  tx<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const out = fn();
      this.db.exec("COMMIT");
      return out;
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }

  getMeta(key: string): string | null {
    const r = this.db.prepare("SELECT value FROM meta WHERE key = ?").get(key) as Row | undefined;
    return r === undefined ? null : String(r.value);
  }

  setMeta(key: string, value: string): void {
    this.db.prepare("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);
  }

  /** Record an event once. A second, different event under the same key is a dedupe conflict. */
  upsertEvent(item: EpochItem, now: number): void {
    const prev = this.db.prepare("SELECT leaf FROM events WHERE event_key = ?").get(item.eventKey) as Row | undefined;
    if (prev !== undefined) {
      if (prev.leaf !== item.leaf) fail(ErrorCode.DEDUPE_CONFLICT, `event ${item.eventKey} already stored with leaf ${String(prev.leaf)}`);
      return;
    }
    this.db
      .prepare("INSERT INTO events (event_key, settled_block, settled_block_hash, kind, leaf, job_id, fields, first_seen) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run(item.eventKey, Number(item.fields.settledBlock), item.fields.settledBlockHash, item.kind, item.leaf, item.jobId, JSON.stringify(item.fields), now);
  }

  deleteEventsFrom(block: number): number {
    return Number(this.db.prepare("DELETE FROM events WHERE settled_block >= ?").run(block).changes);
  }

  countEvents(): number {
    return Number((this.db.prepare("SELECT COUNT(*) AS n FROM events").get() as Row).n);
  }

  insertEpoch(built: BuiltEpoch, digest: Hex, now: number): EpochRow {
    const m = built.msg;
    const res = this.db
      .prepare(
        "INSERT INTO epochs (epoch, status, genesis, from_block, to_block, to_block_hash, count, root, digest, dropped, totals, created_at) VALUES (?, 'active', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(Number(m.epoch), m.genesis, Number(m.fromBlock), Number(m.toBlock), m.toBlockHash, Number(m.count), m.root, digest, JSON.stringify(built.dropped), JSON.stringify(built.totals), now);
    const id = Number(res.lastInsertRowid);
    const ins = this.db.prepare("INSERT INTO leaves (epoch_id, position, leaf, job_id, event_key, kind, fields, proof) VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
    built.items.forEach((it, i) => ins.run(id, i, it.leaf, it.jobId, it.eventKey, it.kind, JSON.stringify(it.fields), JSON.stringify(it.proof)));
    return this.epochById(id)!;
  }

  epochById(id: number): EpochRow | null {
    const r = this.db.prepare("SELECT * FROM epochs WHERE id = ?").get(id) as Row | undefined;
    return r === undefined ? null : toEpoch(r);
  }

  activeEpoch(epoch: number): EpochRow | null {
    const r = this.db.prepare("SELECT * FROM epochs WHERE epoch = ? AND status = 'active'").get(epoch) as Row | undefined;
    return r === undefined ? null : toEpoch(r);
  }

  lastActiveEpoch(): EpochRow | null {
    const r = this.db.prepare("SELECT * FROM epochs WHERE status = 'active' ORDER BY epoch DESC LIMIT 1").get() as Row | undefined;
    return r === undefined ? null : toEpoch(r);
  }

  listActiveEpochs(limit: number, offset: number, order: "asc" | "desc" = "desc"): EpochRow[] {
    return (this.db.prepare(`SELECT * FROM epochs WHERE status = 'active' ORDER BY epoch ${order === "asc" ? "ASC" : "DESC"} LIMIT ? OFFSET ?`).all(limit, offset) as Row[]).map(toEpoch);
  }

  countActiveEpochs(): number {
    return Number((this.db.prepare("SELECT COUNT(*) AS n FROM epochs WHERE status = 'active'").get() as Row).n);
  }

  /** Earlier versions of an epoch that a reorg replaced, newest first. */
  reorgedVersions(epoch: number): EpochRow[] {
    return (this.db.prepare("SELECT * FROM epochs WHERE epoch = ? AND status = 'reorged' ORDER BY id DESC").all(epoch) as Row[]).map(toEpoch);
  }

  /** Retire every active epoch from `epoch` on. Their leaves and signatures stay for the record. */
  markReorged(epoch: number, reason: string, now: number): number {
    return Number(this.db.prepare("UPDATE epochs SET status = 'reorged', reorged_at = ?, reorg_reason = ? WHERE status = 'active' AND epoch >= ?").run(now, reason, epoch).changes);
  }

  leaves(epochId: number): LeafRow[] {
    return (this.db.prepare("SELECT l.*, e.epoch FROM leaves l JOIN epochs e ON e.id = l.epoch_id WHERE l.epoch_id = ? ORDER BY l.position").all(epochId) as Row[]).map(toLeaf);
  }

  distinctSettledBlocks(epochId: number): { block: number; hash: Hex }[] {
    return (this.db.prepare("SELECT DISTINCT json_extract(fields, '$.settledBlock') AS b, json_extract(fields, '$.settledBlockHash') AS h FROM leaves WHERE epoch_id = ?").all(epochId) as Row[]).map((r) => ({
      block: Number(r.b),
      hash: r.h as Hex,
    }));
  }

  activeLeafByHash(leaf: string): LeafRow | null {
    const r = this.db.prepare("SELECT l.*, e.epoch FROM leaves l JOIN epochs e ON e.id = l.epoch_id WHERE l.leaf = ? AND e.status = 'active'").get(leaf) as Row | undefined;
    return r === undefined ? null : toLeaf(r);
  }

  activeLeafByJobId(jobId: string): LeafRow | null {
    const r = this.db.prepare("SELECT l.*, e.epoch FROM leaves l JOIN epochs e ON e.id = l.epoch_id WHERE l.job_id = ? AND e.status = 'active'").get(jobId) as Row | undefined;
    return r === undefined ? null : toLeaf(r);
  }

  addSignature(epochId: number, signer: Hex, signature: Hex, origin: string, now: number): boolean {
    const res = this.db.prepare("INSERT OR IGNORE INTO signatures (epoch_id, signer, signature, origin, received_at) VALUES (?, ?, ?, ?, ?)").run(epochId, signer, signature, origin, now);
    return Number(res.changes) === 1;
  }

  signatures(epochId: number): SignatureRow[] {
    return (this.db.prepare("SELECT * FROM signatures WHERE epoch_id = ? ORDER BY signer").all(epochId) as Row[]).map((r) => ({
      signer: r.signer as Hex,
      signature: r.signature as Hex,
      origin: String(r.origin),
      receivedAt: Number(r.received_at),
    }));
  }

  /** Digests this attester has signed for an epoch number, across every version. */
  signedDigests(epoch: number, signer: Hex): Hex[] {
    return (this.db.prepare("SELECT e.digest FROM signatures s JOIN epochs e ON e.id = s.epoch_id WHERE e.epoch = ? AND s.signer = ?").all(epoch, signer) as Row[]).map((r) => r.digest as Hex);
  }

  addAlert(kind: string, detail: string, now: number): void {
    this.db.prepare("INSERT INTO alerts (at, kind, detail) VALUES (?, ?, ?)").run(now, kind, detail);
  }

  recentAlerts(limit = 20): Alert[] {
    return (this.db.prepare("SELECT * FROM alerts ORDER BY id DESC LIMIT ?").all(limit) as Row[]).map((r) => ({ id: Number(r.id), at: Number(r.at), kind: String(r.kind), detail: String(r.detail) }));
  }
}
