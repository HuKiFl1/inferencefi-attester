import type { Hex } from "../bytes.js";
import { type AttesterSet, aggregate, checkSignature } from "../attest/quorum.js";
import type { AttesterSigner, Domain } from "../attest/signer.js";
import { type BlockRef, buildEpoch, msgFromJson } from "../epoch/builder.js";
import { ErrorCode, fail, isReceiptRootError } from "../errors.js";
import { encodeHookData } from "../format/hookData.js";
import { processProof } from "../format/merkle.js";
import { digest712 } from "../format/rootmsg.js";
import { leafOf, settlementFromJson } from "../format/settlement.js";
import { type Logger, silentLogger } from "../log.js";
import type { EpochRow, LeafRow, Store } from "../store/db.js";
import type { EventSource, FetchLike } from "../source/types.js";
import { checkUrl } from "../source/http.js";

export interface NodeConfig {
  readonly genesis: Hex;
  /** First block of epoch 1. */
  readonly startBlock: number;
  /** An epoch closes at the finalized head, or after this many blocks if the head is further. */
  readonly epochMaxBlocks: number;
  /** Wait until at least this many finalized blocks are past the epoch's start before closing it. */
  readonly epochMinBlocks: number;
  readonly domain: Domain;
  readonly attesterSet: AttesterSet;
  /** How many of the latest epochs to re-check against the source each tick. */
  readonly reorgCheckEpochs: number;
  /** Also re-check each leaf's settledBlockHash, not just the pinned toBlockHash. */
  readonly checkLeafBlocks: boolean;
  /**
   * Sign a rebuilt epoch even though this attester signed a different root for
   * the same epoch number. Off by default: two quorum-signed roots for one epoch
   * freeze FlopReceiptRoot for good.
   */
  readonly resignAfterReorg: boolean;
  readonly maxEpochsPerTick: number;
  readonly peers: readonly string[];
}

export interface SignedRoot {
  readonly msg: EpochRow["msg"];
  readonly digest: Hex;
  readonly domain: { name: "FlopReceiptRoot"; version: "1"; chainId: string; verifyingContract: Hex };
  readonly attesters: readonly Hex[];
  readonly threshold: number;
  readonly signatures: Hex[];
  readonly signers: Hex[];
  readonly quorum: boolean;
}

export interface TickResult {
  readonly finalized: BlockRef;
  readonly built: number[];
  readonly reorgedFrom: number | null;
  readonly signed: number[];
}

export interface NodeStatus {
  lastTickAt: number | null;
  lastTickOk: boolean;
  lastError: string | null;
  finalized: BlockRef | null;
  ticks: number;
}

export class AttesterNode {
  readonly status: NodeStatus = { lastTickAt: null, lastTickOk: false, lastError: null, finalized: null, ticks: 0 };
  #running: Promise<TickResult> | null = null;

  constructor(
    readonly cfg: NodeConfig,
    readonly source: EventSource,
    readonly store: Store,
    readonly signer: AttesterSigner | null = null,
    readonly log: Logger = silentLogger,
    readonly fetchImpl: FetchLike = globalThis.fetch as unknown as FetchLike,
    readonly now: () => number = Date.now,
  ) {
    if (signer !== null && !cfg.attesterSet.attesters.includes(signer.address)) {
      log.warn("signer is not in the attester set; running without signing", { signer: signer.address });
    }
    for (const p of cfg.peers) checkUrl(p, "peer url");
  }

  get canSign(): boolean {
    return this.signer !== null && this.cfg.attesterSet.attesters.includes(this.signer.address);
  }

  /** One pass: genesis and finality checks, reorg check, build ready epochs, sign, pull peer signatures. Serialized. */
  tick(): Promise<TickResult> {
    if (this.#running) return this.#running;
    this.#running = this.#tick()
      .then((r) => {
        Object.assign(this.status, { lastTickAt: this.now(), lastTickOk: true, lastError: null, finalized: r.finalized, ticks: this.status.ticks + 1 });
        return r;
      })
      .catch((e: unknown) => {
        const message = e instanceof Error ? e.message : String(e);
        Object.assign(this.status, { lastTickAt: this.now(), lastTickOk: false, lastError: message, ticks: this.status.ticks + 1 });
        this.log.error("tick failed", { error: message });
        throw e;
      })
      .finally(() => {
        this.#running = null;
      });
    return this.#running;
  }

  async #tick(): Promise<TickResult> {
    this.source.advance?.();
    const g = (await this.source.genesis()).toLowerCase();
    if (g !== this.cfg.genesis) {
      this.#alert("wrong-genesis", `source reports genesis ${g}, pinned ${this.cfg.genesis}`);
      fail(ErrorCode.WrongGenesis, `source genesis ${g} is not the pinned ${this.cfg.genesis}`);
    }
    const fin = await this.source.finalizedHead();
    const prevRaw = this.store.getMeta("finalized");
    const prev = prevRaw === null ? null : (JSON.parse(prevRaw) as BlockRef);
    let regressed = false;
    if (prev !== null && fin.number < prev.number) {
      regressed = true;
      this.#alert("finality-regression", `finalized head went from ${prev.number} back to ${fin.number}`);
    } else if (prev !== null && fin.number === prev.number && fin.hash !== prev.hash) {
      this.#alert("finalized-hash-changed", `finalized block ${fin.number} changed hash ${prev.hash} -> ${fin.hash}`);
    }
    this.store.setMeta("finalized", JSON.stringify(fin));

    const reorgedFrom = await this.checkReorgs();
    const built = regressed ? [] : await this.#buildReady(fin);
    const signed = this.#signPending();
    await this.#pullPeers();
    return { finalized: fin, built, reorgedFrom, signed };
  }

  /**
   * Re-read the pinned hashes of the latest epochs. On the first mismatch,
   * retire that epoch and every later one, drop their events, and let the
   * next build start again at that epoch's fromBlock.
   */
  async checkReorgs(): Promise<number | null> {
    const recent = this.store.listActiveEpochs(this.cfg.reorgCheckEpochs, 0, "desc").reverse();
    for (const e of recent) {
      const to = Number(e.msg.toBlock);
      const h = await this.source.blockHash(to);
      if (h !== null && h !== e.msg.toBlockHash) {
        this.#reorgAt(e, `toBlock ${to} hash ${e.msg.toBlockHash} is now ${h}`);
        return e.epoch;
      }
      if (this.cfg.checkLeafBlocks) {
        for (const b of this.store.distinctSettledBlocks(e.id)) {
          const bh = await this.source.blockHash(b.block);
          if (bh !== null && bh !== b.hash) {
            this.#reorgAt(e, `settled block ${b.block} hash ${b.hash} is now ${bh}`);
            return e.epoch;
          }
        }
      }
    }
    return null;
  }

  #reorgAt(e: EpochRow, reason: string): void {
    const now = this.now();
    const n = this.store.tx(() => {
      const retired = this.store.markReorged(e.epoch, reason, now);
      this.store.deleteEventsFrom(Number(e.msg.fromBlock));
      return retired;
    });
    this.#alert("reorg", `epoch ${e.epoch}: ${reason}; retired ${n} epoch(s), rebuilding from block ${e.msg.fromBlock}`);
  }

  async #buildReady(fin: BlockRef): Promise<number[]> {
    const built: number[] = [];
    for (let i = 0; i < this.cfg.maxEpochsPerTick; i++) {
      const last = this.store.lastActiveEpoch();
      const epoch = last === null ? 1 : last.epoch + 1;
      const from = last === null ? this.cfg.startBlock : Number(last.msg.toBlock) + 1;
      if (fin.number < from + this.cfg.epochMinBlocks - 1) break;
      const to = Math.min(fin.number, from + this.cfg.epochMaxBlocks - 1);
      const toHash = to === fin.number ? fin.hash : await this.source.blockHash(to);
      if (toHash === null) {
        this.#alert("missing-hash", `source has no hash for finalized block ${to}; epoch ${epoch} waits`);
        break;
      }
      const rows = await this.source.settlements(from, to);
      const b = buildEpoch({ rows, genesis: this.cfg.genesis, epoch, fromBlock: from, to: { number: to, hash: toHash } });
      const digest = digest712(msgFromJson(b.msg), this.cfg.domain.chainId, this.cfg.domain.verifyingContract);
      const now = this.now();
      this.store.tx(() => {
        for (const it of b.items) this.store.upsertEvent(it, now);
        this.store.insertEpoch(b, digest, now);
      });
      this.log.info("epoch built", { epoch, fromBlock: from, toBlock: to, count: b.msg.count, root: b.msg.root, dropped: b.dropped });
      built.push(epoch);
      if (to === fin.number) break;
    }
    return built;
  }

  #signPending(): number[] {
    if (!this.canSign) return [];
    const me = this.signer!.address;
    const signed: number[] = [];
    const rows = this.store.db
      .prepare("SELECT e.id FROM epochs e WHERE e.status = 'active' AND NOT EXISTS (SELECT 1 FROM signatures s WHERE s.epoch_id = e.id AND s.signer = ?) ORDER BY e.epoch")
      .all(me) as { id: number }[];
    for (const { id } of rows) {
      const e = this.store.epochById(Number(id))!;
      const earlier = this.store.signedDigests(e.epoch, me).filter((d) => d !== e.digest);
      if (earlier.length > 0 && !this.cfg.resignAfterReorg) {
        if (this.store.getMeta(`resign-blocked:${e.id}`) === null) {
          this.store.setMeta(`resign-blocked:${e.id}`, "1");
          this.#alert("resign-blocked", `epoch ${e.epoch} was rebuilt after a reorg; this attester already signed root(s) for it, so it will not sign ${e.msg.root} (set RESIGN_AFTER_REORG=true to override)`);
        }
        continue;
      }
      const sig = this.signer!.signDigest(e.digest);
      this.store.addSignature(e.id, me, sig, "self", this.now());
      signed.push(e.epoch);
      this.log.info("epoch signed", { epoch: e.epoch, root: e.msg.root, digest: e.digest, signer: me });
    }
    return signed;
  }

  /** Accept an attester signature for the active version of an epoch. Throws on an invalid or outsider signature. */
  addSignature(epoch: number, signature: string, origin: string): SignedRoot {
    const e = this.store.activeEpoch(epoch);
    if (e === null) fail(ErrorCode.NOT_FOUND, `no active epoch ${epoch}`);
    const c = checkSignature(this.cfg.attesterSet, e.digest, signature);
    if (this.store.addSignature(e.id, c.signer, c.signature, origin, this.now())) {
      this.log.info("signature accepted", { epoch, signer: c.signer, origin });
    }
    return this.signedRoot(e);
  }

  async #pullPeers(): Promise<void> {
    if (this.cfg.peers.length === 0) return;
    const pending = this.store.listActiveEpochs(32, 0, "desc").filter((e) => !this.signedRoot(e).quorum);
    for (const peer of this.cfg.peers) {
      for (const e of pending) {
        try {
          const r = await this.fetchImpl(`${peer.replace(/\/+$/, "")}/epochs/${e.epoch}`, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(10_000) });
          if (!r.ok) continue;
          const body = (await r.json()) as { msg?: { root?: string }; signedRoot?: { signatures?: unknown } };
          if (body.msg?.root !== undefined && body.msg.root !== e.msg.root) {
            this.#alert("peer-disagreement", `peer ${new URL(peer).host} has root ${body.msg.root} for epoch ${e.epoch}, ours is ${e.msg.root}`);
            continue;
          }
          const sigs = Array.isArray(body.signedRoot?.signatures) ? (body.signedRoot!.signatures as unknown[]) : [];
          for (const s of sigs) {
            try {
              this.addSignature(e.epoch, String(s), `peer:${new URL(peer).host}`);
            } catch (err) {
              if (!isReceiptRootError(err)) throw err;
            }
          }
        } catch (err) {
          this.log.warn("peer pull failed", { peer: new URL(peer).host, epoch: e.epoch, error: err instanceof Error ? err.message : String(err) });
        }
      }
    }
  }

  signedRoot(e: EpochRow): SignedRoot {
    const agg = aggregate(this.cfg.attesterSet, e.digest, this.store.signatures(e.id).map((s) => s.signature));
    return {
      msg: e.msg,
      digest: e.digest,
      domain: { name: "FlopReceiptRoot", version: "1", chainId: this.cfg.domain.chainId.toString(), verifyingContract: this.cfg.domain.verifyingContract },
      attesters: this.cfg.attesterSet.attesters,
      threshold: this.cfg.attesterSet.threshold,
      signatures: agg.signatures,
      signers: agg.signers,
      quorum: agg.quorum,
    };
  }

  /** Leaf, proof and everything a consumer needs to call `FlopReceiptRoot.verify` or the IF-D8 hook. */
  receipt(l: LeafRow) {
    const e = this.store.epochById(l.epochId)!;
    const settlement = settlementFromJson(l.fields);
    const verified = leafOf(settlement) === l.leaf && (e.msg.root === processProof(l.leaf, l.proof));
    const sr = this.signedRoot(e);
    return {
      epoch: e.epoch,
      leaf: l.leaf,
      jobId: l.jobId,
      eventKey: l.eventKey,
      kind: l.kind,
      settlement: l.fields,
      proof: l.proof,
      root: e.msg.root,
      verified,
      hookData: encodeHookData({ epoch: BigInt(e.epoch), settlement, proof: l.proof }),
      signedRoot: { msg: sr.msg, digest: sr.digest, signatures: sr.signatures, quorum: sr.quorum, threshold: sr.threshold },
    };
  }

  #alert(kind: string, detail: string): void {
    const last = this.store.recentAlerts(1)[0];
    if (last !== undefined && last.kind === kind && last.detail === detail) {
      this.log.debug(kind, { detail, repeated: true });
      return;
    }
    this.store.addAlert(kind, detail, this.now());
    this.log.warn(kind, { detail });
  }
}
