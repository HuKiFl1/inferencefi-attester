import { type Hex, bytesToHex, hexToBytes, utf8 } from "../src/bytes.js";
import { keccak256 } from "../src/hash/index.js";
import { addressOfPrivateKey } from "../src/attest/ecdsa.js";

/**
 * Well-known THROWAWAY test attester keys: keccak256 of a public label, the
 * same derivation flop-receipt-root uses for its fixture signatures. Anyone
 * can compute them, so they must never hold funds or sign for a real
 * deployment. Derived at runtime so no key material sits in the repo.
 */
export const testKey = (i: number): Hex => bytesToHex(keccak256(utf8(`flop-receipt-root test attester ${i}`)));
export const testAddress = (i: number): Hex => addressOfPrivateKey(hexToBytes(testKey(i)));

/** The fixture's test domain: anvil's chain id and a placeholder contract. */
export const TEST_CHAIN_ID = 31337n;
export const TEST_CONTRACT: Hex = "0x000000000000000000000000000000000000f10b";
