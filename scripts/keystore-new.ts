// Create a fresh attester key as an encrypted v3 keystore. Prints the address only.
//   read -rs PW && printf '%s' "$PW" | npm run -s keystore:new -- /secure/path/attester.json
import { randomBytes } from "node:crypto";
import { existsSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { addressOfPrivateKey, isValidPrivateKey } from "../src/attest/ecdsa.js";
import { encryptKeystore } from "../src/attest/keystore.js";

const target = process.argv[2];
if (!target) {
  console.error("usage: npm run keystore:new -- <output path>   (password on stdin)");
  process.exit(2);
}
const out = resolve(target);
if (out.startsWith(resolve(new URL("..", import.meta.url).pathname))) {
  console.error("refusing to write a keystore inside the repository");
  process.exit(2);
}
if (existsSync(out)) {
  console.error("refusing to overwrite an existing file");
  process.exit(2);
}
const chunks: Buffer[] = [];
for await (const c of process.stdin) chunks.push(c as Buffer);
const password = Buffer.concat(chunks).toString("utf8").replace(/\r?\n$/, "");
if (password.length < 12) {
  console.error("password must be at least 12 characters");
  process.exit(2);
}
let key = randomBytes(32);
while (!isValidPrivateKey(key)) key = randomBytes(32);
writeFileSync(out, JSON.stringify(encryptKeystore(key, password)) + "\n", { mode: 0o600 });
console.log(JSON.stringify({ address: addressOfPrivateKey(key), keystore: out }));
key.fill(0);
