import { type IncomingMessage, type Server, type ServerResponse, createServer } from "node:http";
import { isHex } from "../bytes.js";
import { ErrorCode, isReceiptRootError } from "../errors.js";
import type { AttesterNode } from "../node/attester.js";

const MAX_BODY = 16 * 1024;

function send(res: ServerResponse, status: number, body: unknown): void {
  const json = JSON.stringify(body, (_k, v: unknown) => (typeof v === "bigint" ? v.toString() : v), 1);
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" });
  res.end(json);
}

const notFound = (res: ServerResponse, what: string) => send(res, 404, { error: "not_found", message: what });
const badRequest = (res: ServerResponse, what: string) => send(res, 400, { error: "bad_request", message: what });

async function readJson(req: IncomingMessage): Promise<unknown> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > MAX_BODY) throw new Error("body too large");
    chunks.push(c as Buffer);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

const intParam = (v: string | null, def: number, max: number): number => {
  const n = v === null ? def : Number(v);
  return Number.isSafeInteger(n) && n >= 0 ? Math.min(n, max) : def;
};

export interface ApiOptions {
  /** Accept attester signatures over POST /epochs/:n/signatures. */
  readonly acceptSignatures?: boolean;
  /** /health reports `stale` when the last successful tick is older than this. */
  readonly staleAfterMs?: number;
}

/**
 * Read API:
 *   GET  /health
 *   GET  /epochs?limit&offset
 *   GET  /epochs/:n                 message, digest, aggregated signatures, quorum, reorged versions
 *   GET  /proof/:leafHash           leaf, settlement, proof, jobId, hookData
 *   GET  /job/:jobId                same, by IF-D8 event-key jobId
 *   POST /epochs/:n/signatures      {"signature":"0x…"} from another attester (k-of-n aggregation)
 */
export function createApi(node: AttesterNode, opts: ApiOptions = {}): Server {
  const { acceptSignatures = true, staleAfterMs = 5 * 60_000 } = opts;
  const store = node.store;

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const parts = url.pathname.split("/").filter(Boolean);
    const method = req.method ?? "GET";

    if (method === "GET" && url.pathname === "/health") {
      const last = store.lastActiveEpoch();
      const fin = node.status.finalized;
      const awaitingQuorum = store.listActiveEpochs(64, 0).filter((e) => !node.signedRoot(e).quorum).map((e) => e.epoch);
      const stale = node.status.lastTickAt === null || Date.now() - node.status.lastTickAt > staleAfterMs;
      const status = node.status.lastTickAt === null ? "starting" : !node.status.lastTickOk ? "error" : stale ? "stale" : "ok";
      send(res, status === "ok" || status === "starting" ? 200 : 503, {
        status,
        source: node.source.name,
        genesis: node.cfg.genesis,
        finalized: fin,
        lastEpoch: last === null ? null : { epoch: last.epoch, toBlock: Number(last.msg.toBlock), root: last.msg.root },
        nextFromBlock: last === null ? node.cfg.startBlock : Number(last.msg.toBlock) + 1,
        lagBlocks: fin === null || last === null ? null : Math.max(0, fin.number - Number(last.msg.toBlock)),
        epochs: store.countActiveEpochs(),
        events: store.countEvents(),
        signer: node.signer === null ? null : { address: node.signer.address, inAttesterSet: node.canSign },
        attesters: node.cfg.attesterSet.attesters,
        threshold: node.cfg.attesterSet.threshold,
        awaitingQuorum,
        lastTickAt: node.status.lastTickAt === null ? null : new Date(node.status.lastTickAt).toISOString(),
        lastError: node.status.lastError,
        alerts: store.recentAlerts(10).map((a) => ({ ...a, at: new Date(a.at).toISOString() })),
      });
      return;
    }

    if (method === "GET" && parts[0] === "epochs" && parts.length === 1) {
      const limit = intParam(url.searchParams.get("limit"), 50, 500);
      const offset = intParam(url.searchParams.get("offset"), 0, Number.MAX_SAFE_INTEGER);
      const epochs = store.listActiveEpochs(limit, offset).map((e) => {
        const sr = node.signedRoot(e);
        return { ...e.msg, digest: e.digest, signatures: sr.signatures.length, quorum: sr.quorum, createdAt: new Date(e.createdAt).toISOString() };
      });
      send(res, 200, { total: store.countActiveEpochs(), limit, offset, epochs });
      return;
    }

    if (parts[0] === "epochs" && parts.length >= 2) {
      const n = Number(parts[1]);
      if (!/^\d+$/.test(parts[1]!) || !Number.isSafeInteger(n)) return badRequest(res, "epoch must be a non-negative integer");
      if (method === "GET" && parts.length === 2) {
        const e = store.activeEpoch(n);
        if (e === null) return notFound(res, `no epoch ${n}`);
        send(res, 200, {
          epoch: e.epoch,
          msg: e.msg,
          digest: e.digest,
          signedRoot: node.signedRoot(e),
          dropped: e.dropped,
          totals: e.totals,
          createdAt: new Date(e.createdAt).toISOString(),
          leaves: url.searchParams.get("leaves") === "1" ? store.leaves(e.id).map((l) => ({ leaf: l.leaf, jobId: l.jobId, eventKey: l.eventKey })) : undefined,
          reorgedVersions: store.reorgedVersions(n).map((r) => ({ msg: r.msg, digest: r.digest, reorgedAt: r.reorgedAt && new Date(r.reorgedAt).toISOString(), reason: r.reorgReason })),
        });
        return;
      }
      if (method === "POST" && parts.length === 3 && parts[2] === "signatures") {
        if (!acceptSignatures) return send(res, 405, { error: "method_not_allowed" });
        let body: unknown;
        try {
          body = await readJson(req);
        } catch {
          return badRequest(res, "body must be JSON under 16 KiB");
        }
        const sig = (body as { signature?: unknown })?.signature;
        if (typeof sig !== "string") return badRequest(res, "signature missing");
        try {
          send(res, 200, node.addSignature(n, sig, "api"));
        } catch (e) {
          if (isReceiptRootError(e, ErrorCode.NOT_FOUND)) return notFound(res, e.message);
          if (isReceiptRootError(e)) return send(res, 422, { error: e.code, message: e.message });
          throw e;
        }
        return;
      }
    }

    if (method === "GET" && parts.length === 2 && (parts[0] === "proof" || parts[0] === "job")) {
      const key = parts[1]!.toLowerCase();
      if (!isHex(key, 32)) return badRequest(res, `${parts[0] === "proof" ? "leaf hash" : "jobId"} must be 32-byte 0x-hex`);
      const l = parts[0] === "proof" ? store.activeLeafByHash(key) : store.activeLeafByJobId(key);
      if (l === null) return notFound(res, `no ${parts[0] === "proof" ? "leaf" : "job"} ${key} in an active epoch`);
      send(res, 200, node.receipt(l));
      return;
    }

    notFound(res, `${method} ${url.pathname}`);
  };

  return createServer((req, res) => {
    handle(req, res).catch((e: unknown) => {
      node.log.error("api error", { path: req.url, error: e instanceof Error ? e.message : String(e) });
      if (!res.headersSent) send(res, 500, { error: "internal" });
      else res.end();
    });
  });
}
