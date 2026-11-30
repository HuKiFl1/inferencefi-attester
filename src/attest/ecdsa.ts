import { secp256k1 } from "@noble/curves/secp256k1";
import { type Hex, bytesToHex, hexToBytes, isHex } from "../bytes.js";
import { ErrorCode, fail } from "../errors.js";
import { keccak256 } from "../hash/index.js";

export function addressOfPublicKey(uncompressed: Uint8Array): Hex {
  return bytesToHex(keccak256(uncompressed.subarray(1)).subarray(12));
}

export function addressOfPrivateKey(key: Uint8Array): Hex {
  return addressOfPublicKey(secp256k1.getPublicKey(key, false));
}

export function isValidPrivateKey(key: Uint8Array): boolean {
  return key.length === 32 && secp256k1.utils.isValidPrivateKey(key);
}

/** 65-byte r ‖ s ‖ v, low s, v ∈ {27, 28}: the only form FlopReceiptRoot accepts. Deterministic (RFC 6979). */
export function signDigest(digest: Hex, key: Uint8Array): Hex {
  const sig = secp256k1.sign(hexToBytes(digest), key, { lowS: true });
  return `0x${sig.r.toString(16).padStart(64, "0")}${sig.s.toString(16).padStart(64, "0")}${(27 + sig.recovery).toString(16)}`;
}

/** Signer address of a 65-byte signature over a digest. Refuses bad length, bad v and high s, as the contract does. */
export function recoverSigner(digest: Hex, signature: string): Hex {
  const sigHex = String(signature).toLowerCase();
  if (!isHex(sigHex, 65)) fail(ErrorCode.BAD_SIGNATURE, "signature must be 65 bytes of 0x-hex");
  const b = hexToBytes(sigHex);
  const v = b[64]!;
  if (v !== 27 && v !== 28) fail(ErrorCode.BAD_SIGNATURE, "bad v");
  let sig;
  try {
    sig = secp256k1.Signature.fromCompact(b.subarray(0, 64)).addRecoveryBit(v - 27);
  } catch {
    fail(ErrorCode.BAD_SIGNATURE, "r or s out of range");
  }
  if (sig.hasHighS()) fail(ErrorCode.BAD_SIGNATURE, "high s");
  try {
    return addressOfPublicKey(sig.recoverPublicKey(hexToBytes(digest)).toRawBytes(false));
  } catch {
    fail(ErrorCode.BAD_SIGNATURE, "signature does not recover");
  }
}
