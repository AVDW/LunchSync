import { test } from 'node:test';
import assert from 'node:assert/strict';
import { toV2Amount, parseCommBankCsv, rawAmountFromExternalId } from './transform.js';

// ── The sign convention, asserted directly on the helper ─────────────────────
// CBA: money OUT = negative, money IN = positive.
// v2:  debit (money out) = positive, credit (money in) = negative.
// So the mapping is a straight negation.

test('toV2Amount: debit (CBA negative / money out) → v2 positive', () => {
  assert.equal(toV2Amount(-45.30), 45.30);
});

test('toV2Amount: credit (CBA positive / money in) → v2 negative', () => {
  assert.equal(toV2Amount(2500), -2500);
});

test('toV2Amount: never emits negative zero', () => {
  assert.equal(toV2Amount(0), 0);
  assert.ok(Object.is(toV2Amount(0), 0));   // i.e. NOT -0
  assert.ok(!Object.is(toV2Amount(0), -0));
});

// ── End-to-end through the parser on a known CBA CSV sample ───────────────────
// Each row uses the raw CBA convention; the parsed `amount` must come out v2-signed.
const SAMPLE = [
  'Date,Amount,Description,Balance',
  '01/06/2026,-45.30,"COLES 1234",7500.00',          // purchase  → debit  → +
  '02/06/2026,2500.00,"SALARY ACME PTY",10000.00',   // salary    → credit → -
  '03/06/2026,-1000.00,"TRANSFER TO SAVINGS",6500.00', // transfer out → debit  → +
  '04/06/2026,500.00,"TRANSFER FROM DAD",7000.00',   // transfer in  → credit → -
].join('\n');

test('parseCommBankCsv applies the v2 sign convention to every kind', () => {
  const txns = parseCommBankCsv(SAMPLE, 153188);
  const amt = Object.fromEntries(txns.map(t => [t.payee, Number(t.amount)]));

  assert.equal(amt['COLES 1234'],          45.30,  'a purchase must be POSITIVE (debit)');
  assert.equal(amt['SALARY ACME PTY'],    -2500,   'a salary credit must be NEGATIVE');
  assert.equal(amt['TRANSFER TO SAVINGS'], 1000,   'a transfer out must be POSITIVE (debit)');
  assert.equal(amt['TRANSFER FROM DAD'],  -500,    'a transfer in must be NEGATIVE (credit)');
});

test('parseCommBankCsv sets v2 insert fields correctly', () => {
  const [t] = parseCommBankCsv('Date,Amount,Description,Balance\n01/06/2026,-45.30,"COLES",7500.00', 153188);
  assert.equal(t.manual_account_id, 153188);   // v2 field, not asset_id
  assert.equal(t.currency, 'aud');
  assert.equal(t.status, 'unreviewed');         // v2 enum, not 'cleared'
  assert.equal(t.date, '2026-06-01');           // ISO 8601
});

test('external_id keys off the RAW CBA amount so dedup stays stable across the fix', () => {
  // The id must NOT change when we flip the sign, or already-imported (and
  // manually-corrected) rows would be re-inserted as new.
  const [t] = parseCommBankCsv('Date,Amount,Description,Balance\n01/06/2026,-45.30,"COLES",7500.00', 153188);
  assert.equal(t.external_id, 'cba-153188-2026-06-01--45.3-COLES');
  assert.equal(Number(t.amount), 45.30); // sent amount is flipped even though the id keeps the raw value
});

test('the sign is flipped exactly once (parser output is already final)', () => {
  // Guards against a second flip sneaking in downstream: feeding the parser's
  // own output sign back through toV2Amount would invert it again.
  const [t] = parseCommBankCsv('Date,Amount,Description,Balance\n02/06/2026,2500.00,"SALARY",1.00', 1);
  assert.equal(Number(t.amount), -2500);             // correct, single flip
  assert.equal(toV2Amount(Number(t.amount)), 2500);  // a second flip would be wrong — proves we must not re-apply
});

// ── Recovering the raw amount from external_id (used by the sign-fix tool) ────

test('rawAmountFromExternalId round-trips what parseCommBankCsv embedded', () => {
  const [t] = parseCommBankCsv('Date,Amount,Description,Balance\n24/06/2026,-195.26,"COMMSEC SECURITI",10.00', 153188);
  // recovered raw is the CBA value; flipping it gives the correct v2 amount
  assert.equal(rawAmountFromExternalId(t.external_id), -195.26);
  assert.equal(toV2Amount(rawAmountFromExternalId(t.external_id)), 195.26);
});

test('rawAmountFromExternalId handles negatives, integers and dashed payees', () => {
  assert.equal(rawAmountFromExternalId('cba-153188-2026-06-24--195.26-Direct Debit COMMSEC'), -195.26);
  assert.equal(rawAmountFromExternalId('cba-153188-2026-06-20-300-Transfer from xx5025'), 300);
  assert.equal(rawAmountFromExternalId('cba-1-2026-06-24-45.5-7-Eleven Fuel'), 45.5); // payee contains a dash
  assert.equal(rawAmountFromExternalId('cba-1-2026-06-24--4.5-CAFE-2'), -4.5);        // dedup suffix ignored
});

test('rawAmountFromExternalId returns null for non-LunchSync ids', () => {
  assert.equal(rawAmountFromExternalId('plaid-abc-123'), null);
  assert.equal(rawAmountFromExternalId(null), null);
  assert.equal(rawAmountFromExternalId(''), null);
});

test('duplicate same-day/same-amount rows get distinct external_ids', () => {
  const csv = [
    'Date,Amount,Description,Balance',
    '01/06/2026,-4.50,"CAFE",100.00',
    '01/06/2026,-4.50,"CAFE",95.50',
  ].join('\n');
  const txns = parseCommBankCsv(csv, 1);
  assert.equal(txns.length, 2);
  assert.notEqual(txns[0].external_id, txns[1].external_id);
  assert.equal(txns[1].external_id.endsWith('-2'), true);
});
