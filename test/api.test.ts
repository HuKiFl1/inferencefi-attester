import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApi } from "../src/api/server.js";
import { decodeHookData } from "../src/format/hookData.js";
import { jobIdOf } from "../src/format/jobId.js";
import { settlementFromJson, type SettlementJson } from "../src/format/settlement.js";
import type { AttesterNode } from "../src/node/attester.js";
import { ReplaySource, captureToRecords } from "../src/source/jsonl.js";
import { DEVNET_GENESIS, makeNode, signer, upstreamEpoch, upstreamHealth, upstreamRows } from "./helpers.js";

const fx = upstreamEpoch();
const servers: Server[] = [];

async function serve(node: AttesterNode): Promise<string> {
  const server = createApi(node);
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

const upstreamNode = (signerIndex: number, peers: string[] = []) =>
  makeNode(new ReplaySource(captureToRecords(upstreamRows(), upstreamHealth())), { genesis: DEVNET_GENESIS, startBlock: 4548551, epochMaxBlocks: 1_000_000, peers }, signerIndex);

const get = async (url: string) => {
  const r = await fetch(url);
  return { status: r.status, body: (await r.json()) as any };
};

let base: string;
let node: AttesterNode;

beforeAll(async () => {
  ({ node } = upstreamNode(1));
  base = await serve(node);
});

afterAll(async () => {
  await Promise.all(servers.map((s) => new Promise((r) => s.close(r))));
});

describe("HTTP API", () => {
  it("/health reports starting before the first tick, then ok", async () => {
    expect((await get(`${base}/health`)).body.status).toBe("starting");
    await node.tick();
    const { status, body } = await get(`${base}/health`);
    expect(status).toBe(200);
    expect(body).toMatchObject({ status: "ok", genesis: DEVNET_GENESIS, epochs: 1, events: 99, threshold: 2, awaitingQuorum: [1], lagBlocks: 0 });
    expect(body.signer.address).toBe(signer(1).address);
    expect(JSON.stringify(body)).not.toMatch(/privateKey|ATTESTER_PRIVATE_KEY/);
  });

  it("GET /epochs lists active epochs", async () => {
    const { body } = await get(`${base}/epochs`);
    expect(body.total).toBe(1);
    expect(body.epochs[0]).toMatchObject({ ...fx.msg, digest: fx.digest, signatures: 1, quorum: false });
  });

  it("GET /epochs/:n returns the message and signed root; POST adds an attester signature", async () => {
    const before = await get(`${base}/epochs/1`);
    expect(before.body.msg).toEqual(fx.msg);
    expect(before.body.signedRoot).toMatchObject({ digest: fx.digest, threshold: 2, quorum: false, domain: { name: "FlopReceiptRoot", version: "1", chainId: "31337", verifyingContract: fx.contract } });

    const post = await fetch(`${base}/epochs/1/signatures`, { method: "POST", body: JSON.stringify({ signature: signer(2).signDigest(fx.digest) }) });
    expect(post.status).toBe(200);
    const after = await get(`${base}/epochs/1`);
    expect(after.body.signedRoot.quorum).toBe(true);
    expect(after.body.signedRoot.signatures).toEqual(fx.sigs);

    const outsider = await fetch(`${base}/epochs/1/signatures`, { method: "POST", body: JSON.stringify({ signature: signer(4).signDigest(fx.digest) }) });
    expect(outsider.status).toBe(422);
    expect(((await outsider.json()) as any).error).toBe("NOT_ATTESTER");
    expect((await fetch(`${base}/epochs/1/signatures`, { method: "POST", body: "nope" })).status).toBe(400);
  });

  it("GET /proof/:leafHash returns the fixture's proof plus jobId and hookData", async () => {
    const item = fx.items[42]!;
    const { status, body } = await get(`${base}/proof/${item.leaf.toUpperCase().replace("0X", "0x")}`);
    expect(status).toBe(200);
    expect(body).toMatchObject({ epoch: 1, leaf: item.leaf, proof: item.proof, settlement: item.fields, root: fx.msg.root, verified: true });
    const s = settlementFromJson(item.fields as unknown as SettlementJson);
    expect(body.jobId).toBe(jobIdOf(s));
    expect(decodeHookData(body.hookData)).toEqual({ epoch: 1n, settlement: s, proof: item.proof });
    expect(body.signedRoot.quorum).toBe(true);
  });

  it("GET /job/:jobId returns the same leaf and proof", async () => {
    const item = fx.items[7]!;
    const jobId = jobIdOf(settlementFromJson(item.fields as unknown as SettlementJson));
    const { body } = await get(`${base}/job/${jobId}`);
    expect(body).toMatchObject({ jobId, leaf: item.leaf, proof: item.proof });
  });

  it("returns 404 and 400 for unknown or malformed input", async () => {
    expect((await get(`${base}/epochs/2`)).status).toBe(404);
    expect((await get(`${base}/epochs/abc`)).status).toBe(400);
    expect((await get(`${base}/proof/0x1234`)).status).toBe(400);
    expect((await get(`${base}/proof/0x${"ab".repeat(32)}`)).status).toBe(404);
    expect((await get(`${base}/job/0x${"ab".repeat(32)}`)).status).toBe(404);
    expect((await get(`${base}/nope`)).status).toBe(404);
  });
});

describe("peer aggregation over HTTP", () => {
  it("two attester nodes pull each other's signatures and both reach the fixture's 2-of-3 signed root", async () => {
    const a = upstreamNode(1);
    const urlA = await serve(a.node);
    const b = upstreamNode(3, [urlA]);
    await serve(b.node);
    await a.node.tick();
    await b.node.tick();
    const sr = b.node.signedRoot(b.store.activeEpoch(1)!);
    expect(sr.quorum).toBe(true);
    expect(sr.signers).toEqual([signer(1).address, signer(3).address].sort((x, y) => (BigInt(x) < BigInt(y) ? -1 : 1)));
    expect(b.store.signatures(b.store.activeEpoch(1)!.id).find((s) => s.signer === signer(1).address)!.origin).toMatch(/^peer:127\.0\.0\.1:/);
  });
});
