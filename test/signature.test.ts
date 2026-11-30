import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createCipheriv, pbkdf2Sync, randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspect } from "node:util";
import { secp256k1 } from "@noble/curves/secp256k1";
import { describe, expect, it } from "vitest";
import { type Hex, bytesToHex, concatBytes, hexToBytes } from "../src/bytes.js";
import { recoverSigner, signDigest } from "../src/attest/ecdsa.js";
import { decryptKeystore, encryptKeystore } from "../src/attest/keystore.js";
import { aggregate, validateAttesterSet } from "../src/attest/quorum.js";
import { loadSignerFromEnv } from "../src/attest/signer.js";
import { isReceiptRootError } from "../src/errors.js";
import { keccak256 } from "../src/hash/index.js";
import { createLogger } from "../src/log.js";
import { chain, label, makeNode, row, signer, testAddress, testKey, upstreamEpoch } from "./helpers.js";

const fx = upstreamEpoch();
const digest = fx.digest;
const N = secp256k1.CURVE.n;
const set = validateAttesterSet({ attesters: [1, 2, 3].map(testAddress), threshold: 2 });

const code = (fn: () => unknown): string | null => {
  try {
    fn();
    return null;
  } catch (e) {
    return isReceiptRootError(e) ? e.code : "OTHER";
  }
};

/** The same signature with s' = n - s and v flipped: valid for ecrecover, refused by the contract. */
function highS(sig: Hex): Hex {
  const b = hexToBytes(sig);
  const s = BigInt(bytesToHex(b.subarray(32, 64)));
  const v = b[64] === 27 ? 28 : 27;
  return `0x${bytesToHex(b.subarray(0, 32)).slice(2)}${(N - s).toString(16).padStart(64, "0")}${v.toString(16)}`;
}

describe("EIP-712 signature recovery", () => {
  it("each test key signs deterministically (RFC 6979) and recovers to its address", () => {
    for (const i of [1, 2, 3]) {
      const sig = signer(i).signDigest(digest);
      expect(sig).toBe(signer(i).signDigest(digest));
      expect(recoverSigner(digest, sig)).toBe(testAddress(i));
      const v = hexToBytes(sig)[64];
      expect([27, 28]).toContain(v);
      expect(BigInt(bytesToHex(hexToBytes(sig).subarray(32, 64))) <= N / 2n).toBe(true);
    }
  });

  it("signRoot over the message equals signing the fixture digest", () => {
    const m = { ...fx.msg, epoch: 1n, fromBlock: BigInt(fx.msg.fromBlock), toBlock: BigInt(fx.msg.toBlock), count: BigInt(fx.msg.count) };
    expect(signer(1).signRoot(m, { chainId: 31337n, verifyingContract: fx.contract })).toBe(signDigest(digest, hexToBytes(testKey(1))));
  });

  it("a signature over another digest recovers to someone else", () => {
    const other = bytesToHex(keccak256(hexToBytes(digest)));
    expect(recoverSigner(other, signer(1).signDigest(digest))).not.toBe(testAddress(1));
  });

  it("refuses high s, bad v and bad length, as the contract does", () => {
    const sig = signer(1).signDigest(digest);
    expect(code(() => recoverSigner(digest, highS(sig)))).toBe("BAD_SIGNATURE");
    expect(code(() => recoverSigner(digest, `${sig.slice(0, -2)}1d`))).toBe("BAD_SIGNATURE");
    expect(code(() => recoverSigner(digest, `${sig.slice(0, -2)}00`))).toBe("BAD_SIGNATURE");
    expect(code(() => recoverSigner(digest, sig.slice(0, -2)))).toBe("BAD_SIGNATURE");
    expect(code(() => recoverSigner(digest, `0x${"00".repeat(65)}`))).toBe("BAD_SIGNATURE");
  });
});

describe("k-of-n aggregation", () => {
  const s1 = signer(1).signDigest(digest);
  const s2 = signer(2).signDigest(digest);
  const s3 = signer(3).signDigest(digest);
  const outsider = signer(4).signDigest(digest);

  it("2 of 3 is a quorum, sorted by signer ascending regardless of arrival order", () => {
    const a = aggregate(set, digest, [s2, s1]);
    const b = aggregate(set, digest, [s1, s2]);
    expect(a.quorum).toBe(true);
    expect(a.signatures).toEqual(b.signatures);
    expect(a.signers).toEqual([...a.signers].sort((x, y) => (BigInt(x) < BigInt(y) ? -1 : 1)));
  });

  it("1 of 3 is not; all 3 are kept", () => {
    expect(aggregate(set, digest, [s3]).quorum).toBe(false);
    expect(aggregate(set, digest, [s1, s2, s3]).signatures).toHaveLength(3);
  });

  it("drops outsiders, malformed and high-s signatures, and repeats by one signer", () => {
    const a = aggregate(set, digest, [s1, s1, outsider, highS(s2), "0x1234"]);
    expect(a.signers).toEqual([testAddress(1)]);
    expect(a.quorum).toBe(false);
    expect(a.rejected.map((r) => r.reason)).toEqual([expect.stringMatching(/NOT_ATTESTER/), expect.stringMatching(/high s/), expect.stringMatching(/65 bytes/)]);
  });

  it("the attester set must be a majority threshold of at most 16 distinct addresses", () => {
    expect(code(() => validateAttesterSet({ attesters: [1, 2, 3, 4].map(testAddress), threshold: 2 }))).toBe("CONFIG");
    expect(code(() => validateAttesterSet({ attesters: [1, 1, 2].map(testAddress), threshold: 2 }))).toBe("CONFIG");
    expect(code(() => validateAttesterSet({ attesters: [1, 2, 3].map(testAddress), threshold: 4 }))).toBe("CONFIG");
    expect(validateAttesterSet({ attesters: [1, 2, 3, 4].map(testAddress), threshold: 3 }).threshold).toBe(3);
  });

  it("the node accepts peer signatures for its digest only and reaches quorum", async () => {
    const src = chain(10);
    src.addRow(row(3, 1));
    const { node } = makeNode(src);
    await node.tick();
    const e = node.store.activeEpoch(1)!;
    expect(code(() => node.addSignature(1, signer(4).signDigest(e.digest), "test"))).toBe("NOT_ATTESTER");
    expect(code(() => node.addSignature(1, signer(2).signDigest(digest), "test"))).toBe("NOT_ATTESTER");
    expect(code(() => node.addSignature(9, signer(2).signDigest(e.digest), "test"))).toBe("NOT_FOUND");
    const sr = node.addSignature(1, signer(3).signDigest(e.digest), "test");
    expect(sr.quorum).toBe(true);
    expect(sr.signers).toEqual([testAddress(1), testAddress(3)].sort((x, y) => (BigInt(x) < BigInt(y) ? -1 : 1)));
  });

  it("a node whose key is not in the attester set indexes but never signs", async () => {
    const src = chain(10);
    src.addRow(row(3, 1));
    const { node, store } = makeNode(src, {}, 4);
    expect(node.canSign).toBe(false);
    expect((await node.tick()).signed).toEqual([]);
    expect(store.signatures(store.activeEpoch(1)!.id)).toEqual([]);
  });
});

describe("key handling", () => {
  const dir = () => mkdtempSync(join(tmpdir(), "flop-attester-ks-"));

  it("loads from ATTESTER_PRIVATE_KEY, removes it from the environment, and never exposes it", () => {
    const key = testKey(2);
    const env: Record<string, string | undefined> = { ATTESTER_PRIVATE_KEY: key };
    const s = loadSignerFromEnv(env)!;
    expect(s.address).toBe(testAddress(2));
    expect(env.ATTESTER_PRIVATE_KEY).toBeUndefined();
    const views = [JSON.stringify(s), String(s), inspect(s, { showHidden: true, depth: 5 }), JSON.stringify({ ...s }), Object.keys(s).join(",")];
    for (const view of views) expect(view.toLowerCase()).not.toContain(key.slice(2));
  });

  it("the logger redacts the key wherever it appears, and secret-looking fields", () => {
    const key = testKey(3);
    loadSignerFromEnv({ ATTESTER_PRIVATE_KEY: key });
    const lines: string[] = [];
    const log = createLogger({ write: (l) => lines.push(l) });
    log.error("oops", { error: `bad ${key}`, nested: { blob: key.slice(2).toUpperCase().toLowerCase() }, privateKey: "x", password: "hunter2hunter2", jobId: label("j") });
    expect(lines.join("\n")).not.toContain(key.slice(2));
    expect(lines.join("\n")).not.toContain("hunter2hunter2");
    expect(lines.join("\n")).toContain(label("j"));
  });

  it("loads from a scrypt v3 keystore with a password file", () => {
    const d = dir();
    try {
      const ks = encryptKeystore(hexToBytes(testKey(1)), "correct horse battery", { n: 1024 });
      writeFileSync(join(d, "ks.json"), JSON.stringify(ks));
      writeFileSync(join(d, "pw"), "correct horse battery\n");
      const env: Record<string, string | undefined> = { ATTESTER_KEYSTORE: join(d, "ks.json"), ATTESTER_KEYSTORE_PASSWORD_FILE: join(d, "pw") };
      expect(loadSignerFromEnv(env)!.address).toBe(testAddress(1));
      expect(JSON.stringify(ks)).not.toContain(testKey(1).slice(2));
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  });

  it("rejects a wrong keystore password and a key set two ways", () => {
    const ks = JSON.stringify(encryptKeystore(hexToBytes(testKey(1)), "right password", { n: 1024 }));
    expect(code(() => decryptKeystore(ks, "wrong password"))).toBe("KEYSTORE");
    expect(code(() => loadSignerFromEnv({ ATTESTER_PRIVATE_KEY: testKey(1), ATTESTER_KEYSTORE: "/nonexistent" }))).toBe("CONFIG");
    expect(code(() => loadSignerFromEnv({ ATTESTER_PRIVATE_KEY: "0x1234" }))).toBe("CONFIG");
    expect(loadSignerFromEnv({})).toBeNull();
  });

  it("decrypts a pbkdf2 v3 keystore", () => {
    const key = hexToBytes(testKey(2));
    const salt = randomBytes(32);
    const iv = randomBytes(16);
    const dk = pbkdf2Sync("pw-pbkdf2-test", salt, 1000, 32, "sha256");
    const c = createCipheriv("aes-128-ctr", dk.subarray(0, 16), iv);
    const ct = Buffer.concat([c.update(key), c.final()]);
    const ks = {
      version: 3,
      crypto: {
        cipher: "aes-128-ctr",
        cipherparams: { iv: iv.toString("hex") },
        ciphertext: ct.toString("hex"),
        kdf: "pbkdf2",
        kdfparams: { c: 1000, dklen: 32, prf: "hmac-sha256", salt: salt.toString("hex") },
        mac: bytesToHex(keccak256(concatBytes(dk.subarray(16, 32), ct))).slice(2),
      },
    };
    expect(bytesToHex(decryptKeystore(JSON.stringify(ks), "pw-pbkdf2-test"))).toBe(testKey(2));
  });
});
