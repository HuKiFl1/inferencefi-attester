import { readFileSync } from "node:fs";
import { inspect } from "node:util";
import { type Hex, hexToBytes, isHex } from "../bytes.js";
import { ErrorCode, fail } from "../errors.js";
import { type RootMsg, digest712 } from "../format/rootmsg.js";
import { addressOfPrivateKey, isValidPrivateKey, signDigest } from "./ecdsa.js";
import { decryptKeystore } from "./keystore.js";
import { registerSecret } from "../log.js";

export interface Domain {
  readonly chainId: bigint;
  readonly verifyingContract: Hex;
}

/**
 * An attester key. The key lives in a private field and is never returned,
 * serialized or printed: `toJSON` and `util.inspect` show only the address.
 */
export class AttesterSigner {
  readonly #key: Uint8Array;
  readonly address: Hex;

  constructor(key: Uint8Array) {
    if (!isValidPrivateKey(key)) fail(ErrorCode.CONFIG, "attester key is not a valid secp256k1 private key");
    this.#key = Uint8Array.from(key);
    this.address = addressOfPrivateKey(this.#key);
  }

  signDigest(digest: Hex): Hex {
    return signDigest(digest, this.#key);
  }

  signRoot(m: RootMsg, d: Domain): Hex {
    return this.signDigest(digest712(m, d.chainId, d.verifyingContract));
  }

  toJSON(): { address: Hex } {
    return { address: this.address };
  }

  toString(): string {
    return `AttesterSigner(${this.address})`;
  }

  [inspect.custom](): string {
    return this.toString();
  }
}

type Env = Record<string, string | undefined>;

/**
 * Load the attester key from the environment only:
 * - `ATTESTER_PRIVATE_KEY` (0x hex), or
 * - `ATTESTER_KEYSTORE` (v3 JSON path) with `ATTESTER_KEYSTORE_PASSWORD` or `ATTESTER_KEYSTORE_PASSWORD_FILE`.
 * Secret variables are removed from `env` once read. Returns null when none is set (read-only indexer mode).
 */
export function loadSignerFromEnv(env: Env = process.env): AttesterSigner | null {
  const raw = env.ATTESTER_PRIVATE_KEY;
  const ksPath = env.ATTESTER_KEYSTORE;
  delete env.ATTESTER_PRIVATE_KEY;
  if (raw !== undefined && raw !== "" && ksPath) fail(ErrorCode.CONFIG, "set ATTESTER_PRIVATE_KEY or ATTESTER_KEYSTORE, not both");
  if (raw !== undefined && raw !== "") {
    const hex = raw.trim().toLowerCase();
    registerSecret(hex);
    if (!isHex(hex, 32)) fail(ErrorCode.CONFIG, "ATTESTER_PRIVATE_KEY must be 32 bytes of 0x-hex");
    return new AttesterSigner(hexToBytes(hex));
  }
  if (ksPath) {
    let password = env.ATTESTER_KEYSTORE_PASSWORD;
    const pwFile = env.ATTESTER_KEYSTORE_PASSWORD_FILE;
    delete env.ATTESTER_KEYSTORE_PASSWORD;
    if (password === undefined && pwFile) password = readFileSync(pwFile, "utf8").replace(/\r?\n$/, "");
    if (password === undefined) fail(ErrorCode.CONFIG, "ATTESTER_KEYSTORE needs ATTESTER_KEYSTORE_PASSWORD or ATTESTER_KEYSTORE_PASSWORD_FILE");
    registerSecret(password);
    const key = decryptKeystore(readFileSync(ksPath, "utf8"), password);
    try {
      return new AttesterSigner(key);
    } finally {
      key.fill(0);
    }
  }
  return null;
}
