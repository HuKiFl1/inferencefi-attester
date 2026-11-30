# flop-attester-node

A reference off-chain attester and indexer node for the
[flop-receipt-root](https://github.com/xbtMelchizedek/flop-receipt-root) v0.3.2
receipt format (tag `v0.3.2`, commit `aa2fa59`), as consumed by Inference
Finance (InferenceFi) through
[HuKiFl1/inferencefi-receipt-root](https://github.com/HuKiFl1/inferencefi-receipt-root).
The hook `jobId` follows upstream's normative `FlopReceiptRoot.jobId.v1`
(xbtMelchizedek/flop-receipt-root commit `19042c3`).

It reads finalized FLOP `computeChannel` Settled / force_settled events, groups
them into contiguous block-range epochs, builds the sorted-pair Merkle root,
signs the EIP-712 `ReceiptRoot` as one of a k-of-n attester set, collects the
other attesters' signatures, and serves roots, proofs and IF-D8 job lookups over
HTTP. It never broadcasts anything, and it holds no funds.

Status: reference implementation. Tested against upstream's fixtures and the
InferenceFi vectors with throwaway test keys only. Not audited, and not run
against any live network or real funds.

## Run it

Needs Node 22.13 or later (it uses the built-in `node:sqlite`).

```sh
npm ci
npm test                     # 128 tests
npm run demo                 # two attester nodes, 2-of-3, on :47821 and :47822
```

`npm run demo` replays upstream's captured devnet settlements
(`examples/devnet-replay.jsonl`) into two in-memory nodes signing with the
public **test** keys. Each node pulls the other's signature. After a few seconds:

```sh
curl localhost:47821/health
curl localhost:47821/epochs/1          # root 0xa206…a511, quorum true: upstream's signed epoch
curl localhost:47821/proof/0xaa8c1f1bb1500d6eafeadf22c091c42eb93eb5777f6950baff3f57136b4fb53b
```

A single node from configuration:

```sh
cp .env.example .env         # edit; .env is git-ignored
npm run build && npm start   # or: npm run dev
```

Without an attester key the node runs as a read-only indexer: it builds and
serves epochs, and it accepts and aggregates other attesters' signatures.

### Docker

```sh
docker build -t flop-attester-node .
docker run --rm -p 47821:47821 --env-file .env -e HOST=0.0.0.0 \
  -v attester-data:/data \
  -v /secure/attester.keystore.json:/run/secrets/attester.keystore.json:ro \
  -v /secure/attester.password:/run/secrets/attester.password:ro \
  -e ATTESTER_KEYSTORE=/run/secrets/attester.keystore.json \
  -e ATTESTER_KEYSTORE_PASSWORD_FILE=/run/secrets/attester.password \
  flop-attester-node
```

The image runs as the unprivileged `node` user, stores SQLite in the `/data`
volume, and has a `/health` healthcheck. No key, endpoint or `.env` file is
baked into the image.

## Architecture

```
            ┌──────────────────────── EventSource (pluggable) ─────────────────────────┐
            │ ReplaySource (JSONL)  │  ExplorerIndexerSource  │  CompositeSource         │
            │ MemorySource (tests)  │  (HTTP indexer API)     │  (indexer rows + Substrate│
            │                       │                         │   JSON-RPC finality/hash) │
            └───────────────┬───────────────────────────────────────────────────────────┘
                            │ genesis(), finalizedHead(), blockHash(n), settlements(from, to)
                            ▼
  AttesterNode.tick()  ── 1. pin genesis      2. finalized head (alert if it regresses)
                       ── 3. reorg check: re-read pinned toBlockHash + every leaf's block hash
                       │      of the latest epochs; on a mismatch, retire that epoch and all later
                       │      ones, drop their events, rebuild from its fromBlock
                       ── 4. build ready epochs (epoch/builder.ts): finalized only, dedupe by
                       │      channelId:settledBlock:eventIndex, sorted-pair tree, EIP-712 digest
                       ── 5. sign (attest/): own key, refuses to sign a 2nd root for an epoch number
                       ── 6. pull peer signatures; k-of-n aggregation (distinct, in-set, low-s, sorted)
                            │
                            ▼
                   Store (SQLite): events, epochs (+ reorged versions), leaves+proofs,
                                   signatures, alerts, meta
                            │
                            ▼
                   HTTP API (api/server.ts)
```

| Path | What |
|---|---|
| `src/format/` | The flop-receipt-root v0.3.2 format, ported from HuKiFl1/inferencefi-receipt-root: 13-word leaf encoding, `leaf = keccak(keccak(abi.encode(LEAF_TYPEHASH, …)))`, OpenZeppelin sorted-pair tree, EIP-712 `ReceiptRoot` digest, the IF-D8 event-key `jobId`, canonical `hookData`, and a model of `FlopReceiptRoot.verify`. |
| `src/hash/` | Keccak-256 (EVM padding), dependency-free. |
| `src/flop/` | Settlement rows to leaf fields: SS58 accounts decoded with the checksum verified, nothing defaulted to zero, only Settled / force_settled rows kept. |
| `src/epoch/builder.ts` | The deterministic epoch build. Byte-compatible with upstream's `buildEpoch` (same message, items, order, proofs, dropped counts and totals on `epoch.json`). |
| `src/source/` | `EventSource` interface; JSONL replay; explorer-style indexer adapter; Substrate JSON-RPC client; composite source that cross-checks every row's block hash against the chain. |
| `src/attest/` | secp256k1 signing (RFC 6979, low s, v 27/28) and recovery; v3 keystore (scrypt or pbkdf2, aes-128-ctr); key loading from env or keystore; k-of-n aggregation. |
| `src/node/attester.ts` | The tick loop above. |
| `src/store/db.ts` | SQLite schema and queries. |
| `src/api/server.ts` | HTTP API. |

### Epochs

Epoch 1 starts at `START_BLOCK`. Epoch `n + 1` starts at `toBlock(n) + 1`, as
the contract requires. An epoch closes at the finalized head, or after
`EPOCH_MAX_BLOCKS` if the head is further ahead. It waits until at least
`EPOCH_MIN_BLOCKS` finalized blocks exist past its start. Its `toBlock` must be
finalized, and the source must be able to give that block's hash, which is
pinned in the signed message. An epoch with no settlements has `count = 0` and
the zero root, which `submit` accepts.

### Finality and reorgs

Nothing above the source's finalized head is ever read into an epoch. Each tick
re-reads the pinned `toBlockHash` of the latest `REORG_CHECK_EPOCHS` epochs,
plus every leaf's `settledBlockHash` when `CHECK_LEAF_BLOCKS=true`. On the first
mismatch:

- that epoch and every later one are marked `reorged` and kept for the record
  (served under `reorgedVersions` on `/epochs/:n`);
- their events are dropped, and the next build restarts at that epoch's
  `fromBlock`;
- a `reorg` alert appears on `/health`.

**Equivocation guard.** Two quorum-signed roots for one epoch freeze
`FlopReceiptRoot` for good. So by default a node never signs a rebuilt epoch
for an epoch number it has already signed. It raises `resign-blocked` instead
and leaves the decision to the operator (`RESIGN_AFTER_REORG=true`). A reorg
below finality means either the finality source or the chain is broken, and
that needs a human.

Other fail-closed checks: a source on another genesis stops the node
(`wrong-genesis`). A finalized head that moves backwards builds nothing
(`finality-regression`). Two different settlements under one
`channelId:settledBlock:eventIndex` key abort the build (`DEDUPE_CONFLICT`); an
exact repeat is deduped. The composite source refuses rows whose block hash the
RPC does not confirm. The indexer adapter refuses a finalized head that the
indexer has not indexed up to.

### Signatures and k-of-n

`ATTESTERS` and `THRESHOLD` must match the contract's constructor: 1 to 16
distinct addresses and a majority threshold (`2k > n`), the same rule
`FlopReceiptRoot` enforces. A signature counts if it is 65 bytes with
`v ∈ {27, 28}` and low `s`, and if it recovers, over this node's digest for the
epoch, to a member of the set. Each attester counts once. `signedRoot.signatures`
is ordered by signer address ascending, which is the order `submit` needs.
Signatures arrive in three ways: the node's own key, `POST
/epochs/:n/signatures`, and pulling `GET /epochs/:n` from `PEER_URLS`. A peer
that reports a different root raises `peer-disagreement`.

### Key handling

- The key is read only from `ATTESTER_PRIVATE_KEY`, or from `ATTESTER_KEYSTORE`
  (v3 JSON) with `ATTESTER_KEYSTORE_PASSWORD` or, preferably,
  `ATTESTER_KEYSTORE_PASSWORD_FILE`. The node deletes these variables from its
  environment once it has read them.
- The key sits in a private class field. `toJSON`, `toString` and
  `util.inspect` show only the address. The logger redacts secret-looking
  fields and scrubs the registered key and password from every line.
- `.env`, keystores, databases and `data/` are git-ignored and excluded from the
  Docker build context. `npm run keystore:new -- <path outside the repo>`
  creates a new key as an encrypted keystore and prints only its address.
- Tests and the demo use the **public throwaway test keys** that upstream also
  uses: `keccak256("flop-receipt-root test attester <i>")`. They are derived at
  runtime, so no key material is in the repo (`test/privacy.test.ts` checks
  this). Anyone can compute them, so never use them for anything real.

## HTTP API

| Route | Returns |
|---|---|
| `GET /health` | `ok` / `starting` (200), `error` / `stale` (503); genesis, finalized head, last epoch, lag, signer address, attester set, epochs awaiting quorum, recent alerts. |
| `GET /epochs?limit&offset` | Active epochs, newest first: message, digest, signature count, quorum. |
| `GET /epochs/:n` | `msg`, `digest`, `signedRoot` (domain, attesters, threshold, sorted signatures, signers, quorum), dropped counts, totals, `reorgedVersions`. Add `?leaves=1` for the leaf list. |
| `GET /proof/:leafHash` | `settlement` (12 fields), `leaf`, `proof`, `root`, `epoch`, `jobId`, `eventKey`, `kind`, `verified` (rehashed locally), canonical IF-D8 `hookData`, and the signed root. |
| `GET /job/:jobId` | The same, looked up by the IF-D8 jobId. |
| `POST /epochs/:n/signatures` | `{"signature":"0x…"}` from another attester. 422 if it is invalid or not from an attester. Disable with `ACCEPT_SIGNATURES=false`. |

`jobId = keccak256(abi.encode(TAG, genesis, channelId, settledBlock, eventIndex))`
with `TAG = keccak256("FlopReceiptRoot.jobId.v1")`, upstream's normative tag
(xbtMelchizedek/flop-receipt-root `19042c3`). `hookData =
abi.encode(uint64 epoch, Settlement s, bytes32[] proof)`.

## Event sources

`SOURCE=replay` reads a JSONL file of `genesis`, `block`, `settlement` and
`finalized` records. A later `block` record for a height replaces its canonical
hash, so a replay can script a reorg. `REPLAY_REVEAL_PER_TICK=N` replays it
gradually. Regenerate the example with `npm run make:replay`.

`SOURCE=indexer` uses `FLOP_INDEXER_URL`, an explorer-style API
(`/api/health`, `/api/blocks/:n`, `/api/settlement-prices`).
`SOURCE=indexer+rpc` also uses `FLOP_RPC_URL`, a Substrate JSON-RPC endpoint. It
takes finality and canonical hashes from the chain, takes the lower of the two
finalized heads, and refuses any row the chain disagrees with. No endpoint is
built in. URLs must be https (plain http is allowed only on loopback) and must
not embed credentials.

To add a source, implement `EventSource` in `src/source/types.ts`:
`genesis()`, `finalizedHead()`, `blockHash(n)`, `settlements(from, to)`.

## Tests

`npm test` runs 128 tests (vitest):

| File | Tests | Covers |
|---|---|---|
| `test/upstream.test.ts` | 13 | Upstream `test/fixtures/epoch.json`: the builder reproduces the message, all 99 items in order (fields, leaf, proof), dropped counts, totals and digest from the raw capture; row order and repeats don't matter; test keys reproduce the fixture's signatures byte for byte; the full node pipeline (replay, builder, SQLite, signer, aggregation) yields upstream's signed root. Fixture sha256 manifest. |
| `test/vectors.test.ts` | 65 | InferenceFi `if-d8-v2.json`: type hashes, domain separator, leaf encodings, 9 trees (also through the node's builder), proof cases, verify cases with digests, canonical and non-canonical hookData, jobId cases under the upstream `FlopReceiptRoot.jobId.v1` tag; plus upstream's six `jobid_vectors.json` cases from `19042c3`. |
| `test/reorg.test.ts` | 13 | Reorg at `toBlock` and inside an epoch; earlier epochs untouched; old versions kept; the equivocation guard; finality gating; waiting on an unknown closing hash; finality regression; wrong genesis; dedupe and conflicts; force_settled; persistence across restart. |
| `test/signature.test.ts` | 15 | Recovery per test key; RFC 6979 determinism; high s, bad v and bad length refused; 2-of-3 aggregation and ordering; outsiders and repeats; majority rule; node and peer acceptance; env and keystore loading (scrypt, pbkdf2); no key in JSON, inspect or logs. |
| `test/sources.test.ts` | 11 | Indexer paging and indexed-head refusal; indexer plus RPC reproducing upstream's epoch; non-canonical rows and a wrong RPC genesis refused; URL rules; JSONL parsing and a scripted reorg; gradual replay; SS58. |
| `test/api.test.ts` | 7 | Every route against upstream's epoch, signature POST up to quorum, 400 and 404 cases, and two nodes aggregating over HTTP. |
| `test/privacy.test.ts` | 4 | No key material, PEM keys, emails or home paths in the repo; ignore rules. |

## Limits

- Attesters are trusted for completeness and correctness. The node can only
  report what its source reports. `indexer+rpc` mode cross-checks block hashes
  against the chain, not event contents. Decoding events over RPC would need
  the chain's runtime metadata.
- Finality is whatever the source reports as finalized.
- Block numbers must fit in a JavaScript safe integer (2^53).
- `node:sqlite` is still marked experimental in Node 22.

## Provenance and license

MIT, © 2026 HuKiFl1 (see `LICENSE`). The format code in `src/format/`,
`src/hash/`, `src/bytes.ts` and `src/errors.ts` comes from
HuKiFl1/inferencefi-receipt-root. Test fixtures under
`test/fixtures/upstream/` are unmodified MIT-licensed copies from
flop-receipt-root v0.3.2, with their licence alongside as MIT requires; see
`test/fixtures/upstream/SOURCE.md`.
