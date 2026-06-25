// ─────────────────────────────────────────────────────────────────────────────
// One-off repair: fix the sign on LunchSync-imported transactions that were
// inserted under the old (inverted) convention.
//
// It scans Lunch Money for transactions whose external_id starts with "cba-"
// (i.e. ours), recomputes the CORRECT v2 amount from the raw bank amount embedded
// in that external_id, and PUTs it back in place — so categories, notes, splits
// and everything else are preserved. No bank re-login, no re-import.
//
// It is IDEMPOTENT: rows already on the correct sign are skipped, so it is safe
// to run more than once and safe even though some rows were corrected manually.
//
//   npm run fix:signs         # DRY RUN — lists what would change, writes nothing
//   npm run fix:signs:apply   # actually writes the corrections
// ─────────────────────────────────────────────────────────────────────────────

import 'dotenv/config';
import { toV2Amount, rawAmountFromExternalId } from './transform.js';

const { LUNCHMONEY_API_KEY } = process.env;
if (!LUNCHMONEY_API_KEY) {
  console.error('✗ Missing LUNCHMONEY_API_KEY — copy .env.example to .env and fill it in');
  process.exit(1);
}

const LM_API     = 'https://api.lunchmoney.dev/v2';
const APPLY      = process.argv.includes('--apply');
const START_DATE = '2025-01-01';
const today      = new Date().toISOString().slice(0, 10);
const headers    = { Authorization: `Bearer ${LUNCHMONEY_API_KEY}`, 'Content-Type': 'application/json' };

const sleep = ms => new Promise(r => setTimeout(r, ms));

// fetch wrapper that backs off on 429 (rate limit)
async function lmFetch(url, opts = {}, tries = 4) {
  for (let i = 0; ; i++) {
    const res = await fetch(url, { ...opts, headers });
    if (res.status !== 429 || i >= tries) return res;
    const wait = (Number(res.headers.get('retry-after')) || 2 * (i + 1)) * 1000;
    console.warn(`  rate-limited, waiting ${Math.round(wait / 1000)}s…`);
    await sleep(wait);
  }
}

async function getAllTransactions() {
  const all = [];
  const limit = 500;
  for (let offset = 0; ; ) {
    const params = new URLSearchParams({
      start_date: START_DATE, end_date: today, limit: String(limit), offset: String(offset),
    });
    const res = await lmFetch(`${LM_API}/transactions?${params}`);
    if (!res.ok) throw new Error(`GET /transactions ${res.status}: ${await res.text()}`);
    const { transactions = [], has_more } = await res.json();
    all.push(...transactions);
    if (!has_more || transactions.length === 0) break;
    offset += transactions.length;
  }
  return all;
}

async function updateAmount(id, amount) {
  const res = await lmFetch(`${LM_API}/transactions/${id}`, {
    method: 'PUT',
    body: JSON.stringify({ amount: String(amount) }),
  });
  if (!res.ok) throw new Error(`PUT /transactions/${id} ${res.status}: ${await res.text()}`);
}

const money = n => Number(n).toFixed(2).padStart(11);

async function main() {
  console.log(`\nLunchSync sign-fix — scanning Lunch Money (${START_DATE} → ${today})`);
  console.log(APPLY
    ? '⚠  APPLY MODE — corrections WILL be written\n'
    : '★ DRY RUN — nothing will be written (re-run with --apply to write)\n');

  const txns = await getAllTransactions();
  const ours = txns.filter(t => (t.external_id || '').startsWith('cba-'));
  console.log(`Found ${ours.length} LunchSync (cba-) transactions out of ${txns.length} total\n`);

  const toFix = [];
  let alreadyOk = 0, unparseable = 0;
  for (const t of ours) {
    const raw = rawAmountFromExternalId(t.external_id);
    if (raw === null) { unparseable++; continue; }
    const correct = toV2Amount(raw);              // same transform the importer uses
    if (Math.abs(Number(t.amount) - correct) < 0.0001) { alreadyOk++; continue; }
    toFix.push({ id: t.id, date: t.date, payee: t.payee, current: Number(t.amount), correct });
  }

  if (toFix.length) {
    console.log(`  ${'DATE'.padEnd(11)}${'CURRENT'.padStart(11)} → ${'CORRECT'.padStart(11)}  PAYEE`);
    for (const f of toFix) {
      console.log(`  ${String(f.date).padEnd(11)}${money(f.current)} → ${money(f.correct)}  ${f.payee}`);
    }
    console.log();
  }
  console.log(`Summary: ${toFix.length} to fix · ${alreadyOk} already correct · ${unparseable} unparseable · ${ours.length} total cba-\n`);

  if (!toFix.length) { console.log('✓  Nothing to fix.'); return; }
  if (!APPLY) { console.log('Dry run only — re-run with --apply (npm run fix:signs:apply) to write these.'); return; }

  let done = 0, failed = 0;
  for (const f of toFix) {
    try {
      await updateAmount(f.id, f.correct);
      done++;
      process.stdout.write(`\r  Updating… ${done}/${toFix.length}`);
    } catch (e) {
      failed++;
      console.error(`\n  ✗ id ${f.id} (${f.payee}): ${e.message}`);
    }
  }
  console.log(`\n✓  Updated ${done}, failed ${failed}`);
}

main().catch(e => { console.error('\n✗  Sign-fix failed:', e.message); process.exit(1); });
