import { type Hex, isHex } from "../bytes.js";
import { ErrorCode, fail, isReceiptRootError } from "../errors.js";
import { recoverSigner } from "./ecdsa.js";

/** The fixed k-of-n attester set the contract was deployed with. */
export interface AttesterSet {
  readonly attesters: readonly Hex[];
  readonly threshold: number;
}

export function validateAttesterSet(set: AttesterSet): AttesterSet {
  const attesters = set.attesters.map((a) => a.toLowerCase() as Hex);
  if (attesters.length === 0 || attesters.length > 16) fail(ErrorCode.CONFIG, "attester set must have 1..16 members");
  if (!attesters.every((a) => isHex(a, 20))) fail(ErrorCode.CONFIG, "attesters must be 20-byte addresses");
  if (new Set(attesters).size !== attesters.length) fail(ErrorCode.CONFIG, "duplicate attester");
  const k = set.threshold;
  if (!Number.isSafeInteger(k) || k < 1 || k > attesters.length) fail(ErrorCode.CONFIG, `threshold ${k} must be 1..${attesters.length}`);
  if (2 * k <= attesters.length) fail(ErrorCode.CONFIG, `threshold ${k} of ${attesters.length} is not a majority`);
  return { attesters: [...attesters].sort(compareAddress), threshold: k };
}

export const compareAddress = (a: string, b: string): number => (BigInt(a) < BigInt(b) ? -1 : BigInt(a) > BigInt(b) ? 1 : 0);

export interface CheckedSignature {
  readonly signer: Hex;
  readonly signature: Hex;
}

/** Recover a signature over `digest` and require the signer to be in the set. */
export function checkSignature(set: AttesterSet, digest: Hex, signature: string): CheckedSignature {
  const signer = recoverSigner(digest, signature);
  if (!set.attesters.includes(signer)) fail(ErrorCode.NOT_ATTESTER, `${signer} is not in the attester set`);
  return { signer, signature: signature.toLowerCase() as Hex };
}

export interface Aggregate {
  /** One signature per distinct attester, sorted by signer address ascending, as `submit` requires. */
  readonly signatures: Hex[];
  readonly signers: Hex[];
  readonly threshold: number;
  readonly quorum: boolean;
  readonly rejected: { signature: string; reason: string }[];
}

/**
 * k-of-n aggregation: keep valid signatures from distinct attesters, drop
 * outsiders, malformed or high-s signatures and repeats by the same signer,
 * and order the rest by signer so the contract can prove they are distinct.
 */
export function aggregate(set: AttesterSet, digest: Hex, signatures: readonly string[]): Aggregate {
  const bySigner = new Map<Hex, Hex>();
  const rejected: { signature: string; reason: string }[] = [];
  for (const sig of signatures) {
    try {
      const c = checkSignature(set, digest, sig);
      if (bySigner.has(c.signer)) {
        if (bySigner.get(c.signer) !== c.signature) rejected.push({ signature: sig, reason: `second signature by ${c.signer}` });
        continue;
      }
      bySigner.set(c.signer, c.signature);
    } catch (e) {
      if (!isReceiptRootError(e)) throw e;
      rejected.push({ signature: sig, reason: e.message });
    }
  }
  const signers = [...bySigner.keys()].sort(compareAddress);
  return {
    signatures: signers.map((s) => bySigner.get(s)!),
    signers,
    threshold: set.threshold,
    quorum: signers.length >= set.threshold,
    rejected,
  };
}
