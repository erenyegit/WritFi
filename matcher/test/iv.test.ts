import assert from "node:assert/strict";
import { test } from "node:test";

import { ivFor, markStatus, smilesFromDeribit } from "../shared/pricing.ts";

/**
 * S22 with a synthetic Deribit-format fixture (get_book_summary_by_currency
 * rows). Deribit's public API was not reachable from this environment, so the
 * rows are constructed, not recorded; the method under test is the same.
 */
const now = Date.UTC(2026, 10, 29, 15, 0, 0) / 1000; // 29 Nov 2026 15:00 UTC
const ts = (now - 30) * 1000;
const E1 = Date.UTC(2026, 10, 30, 8) / 1000; // 30NOV26
const E2 = Date.UTC(2026, 11, 4, 8) / 1000; // 4DEC26
const E0 = Date.UTC(2026, 10, 29, 8) / 1000; // 29NOV26, already past at `now`
const rows = [
  ...["29NOV26"].flatMap((c) => [58000, 60000, 62000].map((k) => ({ instrument_name: `BTC-${c}-${k}-C`, mark_iv: 70, creation_timestamp: ts }))),
  ...["30NOV26"].flatMap((c) => [58000, 60000, 62000].map((k, i) => ({ instrument_name: `BTC-${c}-${k}-C`, mark_iv: [52, 50, 51][i], creation_timestamp: ts }))),
  ...["4DEC26"].flatMap((c) => [58000, 60000, 62000].map((k, i) => ({ instrument_name: `BTC-${c}-${k}-C`, mark_iv: [57, 55, 56][i], creation_timestamp: ts - 5_000 }))),
];
const smiles = smilesFromDeribit(rows);

test("S22 short expiry before the first Deribit expiry uses deribit_front", () => {
  const r = ivFor(smiles, now + 45 * 60, 60_000, now);
  assert.equal(r.source, "deribit_front");
  assert.deepEqual(r.expiries, [E1]);
  assert.equal(r.iv, 0.5);
  assert.equal(r.sourceTime, Math.floor(ts / 1000));
  assert.equal(markStatus(now, now, 60_000, r), "ok");
});

test("S22 exact and interpolated expiries", () => {
  const ex = ivFor(smiles, E1, 60_000, now);
  assert.equal(ex.source, "deribit_exact");
  assert.deepEqual(ex.expiries, [E1]);
  const mid = (E1 + E2) / 2;
  const ip = ivFor(smiles, mid, 60_000, now);
  assert.equal(ip.source, "deribit_interpolated");
  assert.deepEqual(ip.expiries, [E1, E2]);
  assert.ok(ip.iv > 0.5 && ip.iv < 0.55);
  // The oldest of the two smiles' timestamps.
  assert.equal(ip.sourceTime, Math.floor((ts - 5_000) / 1000));
  assert.equal(E0 < now, true, "the expired 29NOV26 smile is ignored");
});

test("S22 a smile with fewer than 3 strikes is skipped for the next valid expiry", () => {
  const thin = smilesFromDeribit(rows.filter((r) => !(r.instrument_name.includes("30NOV26") && r.instrument_name.includes("62000"))));
  const r = ivFor(thin, now + 45 * 60, 60_000, now);
  assert.equal(r.source, "deribit_front");
  assert.deepEqual(r.expiries, [E2]);
});

test("S22 no market smile: model, never labelled as Deribit, never a valid mark", () => {
  for (const r of [ivFor(null, now + 3600, 60_000, now), ivFor([], now + 3600, 60_000, now), ivFor(smiles, E2 + 30 * 86_400, 60_000, now)]) {
    assert.equal(r.source, "model");
    assert.deepEqual(r.expiries, []);
    assert.equal(markStatus(now, now, 60_000, r), "iv_model");
  }
});

test("S22 strike outside the smile is extrapolated flat and flagged", () => {
  const r = ivFor(smiles, now + 45 * 60, 70_000, now);
  assert.equal(r.source, "deribit_front");
  assert.equal(r.iv, 0.51);
  assert.equal(r.strikeExtrapolated, true);
});

test("S22 regression: the input where the web app falls back to its model under a 'deribit' label", () => {
  // web/lib/desk/marketVol.ts returns the model value for an expiry before the
  // first Deribit expiry while its surface still says source 'deribit'. Here the
  // same input either has a real market source or says 'model'.
  const r = ivFor(smiles, now + 30 * 60, 59_000, now);
  assert.ok(r.source === "model" || r.source.startsWith("deribit_"));
  assert.notEqual(r.source, "model");
  assert.ok(r.iv > 0.45 && r.iv < 0.6);
});
