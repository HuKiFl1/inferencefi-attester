import { createCipheriv, createDecipheriv, pbkdf2Sync, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import { bytesToHex, concatBytes, hexToBytes } from "../bytes.js";
import { ErrorCode, fail } from "../errors.js";
import { keccak256 } from "../hash/index.js";
import { addressOfPrivateKey } from "./ecdsa.js";

/** Web3 Secret Storage v3 (the format geth, foundry `cast wallet` and ethers write). */
export interface KeystoreV3 {
  version: 3;
  id?: string;
  address?: string;
  crypto: {
    cipher: "aes-128-ctr";
    cipherparams: { iv: string };
    ciphertext: string;
    kdf: "scrypt" | "pbkdf2";
    kdfparams: Record<string, unknown>;
    mac: string;
  };
}

const unprefixed = (h: string) => hexToBytes(`0x${String(h).toLowerCase().replace(/^0x/, "")}`);

function deriveKey(ks: KeystoreV3, password: string): Buffer {
  const p = ks.crypto.kdfparams;
  const salt = Buffer.from(unprefixed(String(p.salt)));
  const dklen = Number(p.dklen);
  if (dklen !== 32) fail(ErrorCode.KEYSTORE, "dklen must be 32");
  if (ks.crypto.kdf === "scrypt") {
    const N = Number(p.n);
    const r = Number(p.r);
    return scryptSync(password, salt, dklen, { N, r, p: Number(p.p), maxmem: 256 * N * r + 1024 * 1024 });
  }
  if (ks.crypto.kdf === "pbkdf2") {
    if (p.prf !== "hmac-sha256") fail(ErrorCode.KEYSTORE, "pbkdf2 prf must be hmac-sha256");
    return pbkdf2Sync(password, salt, Number(p.c), dklen, "sha256");
  }
  fail(ErrorCode.KEYSTORE, `unsupported kdf ${String(ks.crypto.kdf)}`);
}

/** Decrypt a v3 keystore. The returned bytes are the private key; callers must not log or persist them. */
export function decryptKeystore(json: string, password: string): Uint8Array {
  let ks: KeystoreV3;
  try {
    ks = JSON.parse(json) as KeystoreV3;
  } catch {
    fail(ErrorCode.KEYSTORE, "keystore is not JSON");
  }
  if (ks?.version !== 3 || ks.crypto?.cipher !== "aes-128-ctr") fail(ErrorCode.KEYSTORE, "only v3 aes-128-ctr keystores are supported");
  const dk = deriveKey(ks, password);
  const ciphertext = Buffer.from(unprefixed(ks.crypto.ciphertext));
  const mac = keccak256(concatBytes(dk.subarray(16, 32), ciphertext));
  const want = unprefixed(ks.crypto.mac);
  if (want.length !== 32 || !timingSafeEqual(Buffer.from(mac), Buffer.from(want))) fail(ErrorCode.KEYSTORE, "wrong password or corrupt keystore");
  const d = createDecipheriv("aes-128-ctr", dk.subarray(0, 16), Buffer.from(unprefixed(ks.crypto.cipherparams.iv)));
  const key = new Uint8Array(Buffer.concat([d.update(ciphertext), d.final()]));
  dk.fill(0);
  if (ks.address !== undefined && bytesToHex(unprefixed(ks.address)) !== addressOfPrivateKey(key)) fail(ErrorCode.KEYSTORE, "keystore address does not match its key");
  return key;
}

/** Encrypt a key as a v3 keystore (scrypt). Used by `npm run keystore:new` and tests. */
export function encryptKeystore(key: Uint8Array, password: string, { n = 1 << 17, r = 8, p = 1 }: { n?: number; r?: number; p?: number } = {}): KeystoreV3 {
  const salt = randomBytes(32);
  const iv = randomBytes(16);
  const dk = scryptSync(password, salt, 32, { N: n, r, p, maxmem: 256 * n * r + 1024 * 1024 });
  const c = createCipheriv("aes-128-ctr", dk.subarray(0, 16), iv);
  const ciphertext = Buffer.concat([c.update(key), c.final()]);
  const mac = keccak256(concatBytes(dk.subarray(16, 32), ciphertext));
  dk.fill(0);
  return {
    version: 3,
    id: randomBytes(16).toString("hex").replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, "$1-$2-$3-$4-$5"),
    address: addressOfPrivateKey(key).slice(2),
    crypto: {
      cipher: "aes-128-ctr",
      cipherparams: { iv: iv.toString("hex") },
      ciphertext: ciphertext.toString("hex"),
      kdf: "scrypt",
      kdfparams: { dklen: 32, n, r, p, salt: salt.toString("hex") },
      mac: bytesToHex(mac).slice(2),
    },
  };
}
