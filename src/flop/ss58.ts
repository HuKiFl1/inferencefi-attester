import { blake2b } from "@noble/hashes/blake2b";
import { type Hex, bytesToHex, concatBytes, utf8 } from "../bytes.js";
import { ErrorCode, fail } from "../errors.js";

const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

function b58decode(s: string): Uint8Array {
  let n = 0n;
  for (const c of s) {
    const i = B58.indexOf(c);
    if (i < 0) fail(ErrorCode.INVALID_INPUT, "ss58: bad base58 character");
    n = n * 58n + BigInt(i);
  }
  const body: number[] = [];
  while (n > 0n) {
    body.unshift(Number(n & 0xffn));
    n >>= 8n;
  }
  let zeros = 0;
  while (s[zeros] === "1") zeros++;
  return concatBytes(new Uint8Array(zeros), Uint8Array.from(body));
}

/** SS58 (Substrate) address to its 32-byte public key, with the blake2b checksum verified. */
export function ss58ToPubkey(addr: string): Hex {
  if (typeof addr !== "string" || addr.length < 40 || addr.length > 60) fail(ErrorCode.INVALID_INPUT, "ss58: bad length");
  const raw = b58decode(addr);
  const prefixLen = raw[0]! & 0b0100_0000 ? 2 : 1;
  if (raw.length !== prefixLen + 32 + 2) fail(ErrorCode.INVALID_INPUT, `ss58: ${raw.length} bytes is not a 32-byte account`);
  const body = raw.subarray(0, prefixLen + 32);
  const sum = blake2b(concatBytes(utf8("SS58PRE"), body), { dkLen: 64 });
  if (sum[0] !== raw[prefixLen + 32] || sum[1] !== raw[prefixLen + 33]) fail(ErrorCode.INVALID_INPUT, "ss58: checksum mismatch");
  return bytesToHex(raw.subarray(prefixLen, prefixLen + 32));
}
