// Build examples/devnet-replay.jsonl from upstream's captured devnet rows and health snapshot.
// Finalized markers every ~20 rows let REPLAY_REVEAL_PER_TICK > 0 close several epochs as the replay
// advances. Replayed in full, the finalized head is the capture's, and epoch 1 from START_BLOCK=4548551
// is upstream's epoch exactly.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { captureToRecords } from "../src/source/jsonl.js";

const dir = new URL("../test/fixtures/upstream/", import.meta.url);
const capture = JSON.parse(readFileSync(new URL("devnet_settlements.json", dir), "utf8"));
const health = JSON.parse(readFileSync(new URL("devnet_health.json", dir), "utf8"));
const out = captureToRecords(capture, health, { finalizeEvery: 20 });

mkdirSync(new URL("../examples/", import.meta.url), { recursive: true });
writeFileSync(new URL("../examples/devnet-replay.jsonl", import.meta.url), out.map((r) => JSON.stringify(r)).join("\n") + "\n");
console.log(`wrote ${out.length} records (${out.filter((r) => r.type === "settlement").length} settlements) to examples/devnet-replay.jsonl`);
