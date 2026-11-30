# Upstream fixtures: flop-receipt-root v0.3.2

Unmodified copies from
[github.com/xbtMelchizedek/flop-receipt-root](https://github.com/xbtMelchizedek/flop-receipt-root)
at tag `v0.3.2` (commit `aa2fa591da38e6981a37693fb101c4f14835826d`), path
`test/fixtures/`, plus the upstream licence, which must travel with them (MIT).

- `epoch.json`: upstream's signed test epoch (99 finalized devnet settlements,
  2-of-3 signatures by public test keys).
- `devnet_settlements.json`, `devnet_health.json`: the raw explorer capture
  upstream built `epoch.json` from.
- `jobid_vectors.json`: upstream's six independent jobId test cases, from
  commit `19042c3e05d6cc259ae2c1c67294f558143ac990` (the normative
  `FlopReceiptRoot.jobId.v1` tag).

`test/upstream.test.ts` fails if any file below changes. The jobId file is
also replayed by `test/vectors.test.ts`.

| File | sha256 |
|---|---|
| `LICENSE` | `31aa4b29f05b8a89be2c2e20e95ee7b116477a166afdf30a57f64a6ba2aea712` |
| `epoch.json` | `09cd2c3e963ed631706771ad90e8ec73a7e51e689da24c8a0d7dfdf11de76da6` |
| `devnet_settlements.json` | `dcc4e940dd068c4da448aadf6277655d0a00f2755512fa570207d4229631e979` |
| `devnet_health.json` | `277eb1828b20c532ffe40f2240bcc4cb0d98ba9e0b4497e771e3bdbd02d440c5` |
| `jobid_vectors.json` | `f4e40f8b874edc3462cf11885933a6460528330ae76e9008b3a20d10dfcc96f8` |
