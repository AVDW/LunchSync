import { chromium } from 'playwright';
import { readFileSync, writeFileSync, mkdirSync, existsSync, unlinkSync } from 'fs';
import 'dotenv/config';
import { parseCommBankCsv, toAusDate } from './transform.js';

const { COMMBANK_CUSTOMER_NUMBER, COMMBANK_PASSWORD, LUNCHMONEY_API_KEY } = process.env;

if (!LUNCHMONEY_API_KEY) {
  console.error('✗ Missing LUNCHMONEY_API_KEY — copy .env.example to .env and fill it in');
  process.exit(1);
}

const MANUAL_LOGIN = !COMMBANK_CUSTOMER_NUMBER || !COMMBANK_PASSWORD;

// ─────────────────────────────────────────────────────────────────────────────
// Config
// ─────────────────────────────────────────────────────────────────────────────

const LM_API       = 'https://api.lunchmoney.dev/v2';
const STATE_DIR    = './state';
const DL_DIR       = './downloads';
const LAST_SYNC    = `${STATE_DIR}/last_sync.json`;
const OVERLAP_DAYS = 5;     // re-fetch this many extra days to catch delayed postings
const HEADLESS     = MANUAL_LOGIN ? false : process.env.HEADLESS === 'true';

// Dry run: parse + sign the transactions and print a preview, but send nothing
// and do not advance the sync date. Trigger with `--dry-run` (npm run sync:dryrun).
const DRY_RUN       = process.argv.includes('--dry-run');
const PREVIEW_LIMIT = Number(process.env.DRYRUN_LIMIT) || 10;

/**
 * Accounts loaded from LUNCHSYNC_ACCOUNTS in .env.
 * Format: comma-separated pairs of "accountNumber:assetId"
 */
const ACCOUNTS = Object.fromEntries(
  (process.env.LUNCHSYNC_ACCOUNTS || '').split(',')
    .map(entry => entry.trim())
    .filter(Boolean)
    .map(entry => {
      const sep = entry.lastIndexOf(':');
      if (sep === -1) return null;
      return [entry.slice(0, sep), Number(entry.slice(sep + 1))];
    })
    .filter(entry => entry && !isNaN(entry[1]))
);

if (!Object.keys(ACCOUNTS).length) {
  console.error('✗ Missing LUNCHSYNC_ACCOUNTS — add account mappings to .env');
  console.error('  Format: LUNCHSYNC_ACCOUNTS=012-123 1001 1234:111111,XXX-XXX XXXX XXXX:111111');
  process.exit(1);
}

// ─────────────────────────────────────────────────────────────────────────────
// Dates
// ─────────────────────────────────────────────────────────────────────────────

function getSinceDate() {
  if (existsSync(LAST_SYNC)) {
    const { lastSync } = JSON.parse(readFileSync(LAST_SYNC, 'utf8'));
    const d = new Date(lastSync);
    d.setDate(d.getDate() - OVERLAP_DAYS);
    return d.toISOString().slice(0, 10);
  }
  // First run: go back 3 months
  const d = new Date();
  d.setMonth(d.getMonth() - 3);
  return d.toISOString().slice(0, 10);
}

function saveSyncTime() {
  mkdirSync(STATE_DIR, { recursive: true });
  writeFileSync(LAST_SYNC, JSON.stringify({ lastSync: new Date().toISOString() }));
}

// ─────────────────────────────────────────────────────────────────────────────
// Lunch Money API
// ─────────────────────────────────────────────────────────────────────────────

const lmHeaders = {
  Authorization: `Bearer ${LUNCHMONEY_API_KEY}`,
  'Content-Type': 'application/json',
};

async function pushTransactions(transactions) {
  if (!transactions.length) return;
  // v2 deduplicates on (external_id, manual_account_id) server-side, so we can
  // safely re-send overlapping days — existing transactions come back in
  // `skipped_duplicates` instead of being inserted again.
  const res = await fetch(`${LM_API}/transactions`, {
    method: 'POST',
    headers: lmHeaders,
    body: JSON.stringify({
      transactions,
      apply_rules: true,
    }),
  });
  if (!res.ok) throw new Error(`LM API error ${res.status}: ${await res.text()}`);
  const result = await res.json();
  const inserted = result.transactions?.length ?? 0;
  const skipped  = result.skipped_duplicates?.length ?? 0;
  console.log(`  → Sent ${transactions.length}, inserted ${inserted} new` +
              (skipped ? `, skipped ${skipped} already-imported` : ''));
}

// Print the first `limit` parsed transactions with their FINAL v2-signed amounts,
// so the sign convention can be eyeballed before a live import. Positive = debit
// (money out), negative = credit (money in).
function previewTransactions(transactions, limit) {
  if (!transactions.length) { console.log('  (no transactions parsed)'); return; }
  console.log(`  ${'DATE'.padEnd(11)}${'V2 AMOUNT'.padStart(13)}  KIND    PAYEE`);
  for (const t of transactions.slice(0, limit)) {
    const amt  = Number(t.amount);
    const kind = amt >= 0 ? 'debit ' : 'credit';
    console.log(`  ${t.date.padEnd(11)}${amt.toFixed(2).padStart(13)}  ${kind}  ${t.payee}`);
  }
  if (transactions.length > limit) {
    console.log(`  … and ${transactions.length - limit} more (showing first ${limit} of ${transactions.length})`);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// NetBank browser automation
// ─────────────────────────────────────────────────────────────────────────────

async function isLoggedIn(page) {
  try {
    await page.waitForSelector('#StartMainContent', { timeout: 4_000 });
    return true;
  } catch {
    return false;
  }
}

async function login(page) {
  console.log('Not logged in — starting login flow...');
  await page.goto('https://www.netbank.com.au/');
  await page.waitForLoadState('networkidle');

  if (MANUAL_LOGIN) {
    console.log('\n⚠  Bank credentials not in .env — log in manually in the browser.');
    console.log('   Waiting up to 5 minutes...\n');
    await page.waitForSelector('.account-list-wrapper', { timeout: 300_000 });
    await page.waitForTimeout(3_000);
  } else {
    await page.fill('input[name="customerNumber"], #customerNumber', COMMBANK_CUSTOMER_NUMBER);
    await page.fill('input[type="password"]', COMMBANK_PASSWORD);
    await page.click('button[type="submit"], #btnLogon');

    console.log('\n⚠  If a NetCode prompt appears, approve it in the CommBank app now.');
    console.log('   Waiting up to 90 seconds...\n');
    await page.waitForSelector('.account-list-wrapper', { timeout: 90_000 });
    await page.waitForTimeout(3_000);
  }

  console.log('✓  Logged in — session saved for future runs\n');
}

async function tryClick(page, selectors, timeout = 3_000) {
  for (const sel of selectors) {
    try { await page.click(sel, { timeout }); return true; } catch { /* try next */ }
  }
  return false;
}

async function goHome(page) {
  await page.click('a[href*="Portfolio/Home/Home.aspx"]');
  await page.waitForLoadState('networkidle');
  await page.waitForTimeout(3_000);
}

async function tryFill(page, selectors, value, timeout = 3_000) {
  for (const sel of selectors) {
    try { await page.fill(sel, value, { timeout }); return true; } catch { /* try next */ }
  }
  return false;
}

// Pick smallest preset date range that covers the since date
function getDateRangeValue(since) {
  const days = Math.ceil((Date.now() - new Date(since).getTime()) / 86_400_000);
  const presets = [
    { value: '1', days: 7 },
    { value: '2', days: 14 },
    { value: '3', days: 30 },
    { value: '4', days: 60 },
    { value: '5', days: 90 },
    { value: '6', days: 120 },
  ];
  return (presets.find(p => p.days >= days) ?? presets.at(-1)).value;
}

async function exportAccountCsv(page, accountName, since) {
  console.log(`  Exporting "${accountName}" since ${since}...`);

  // Click the account matching this account number
  try {
    const row = page.locator('.account-info', {
      has: page.locator(`span[aria-hidden="true"]:has-text("${accountName}")`)
    });
    await row.locator('.account-link').click({ timeout: 6_000 });
  } catch {
    console.warn(`  ⚠ Could not find account "${accountName}" — verify the number matches NetBank exactly`);
    return null;
  }

  await page.waitForLoadState('networkidle');

  // Mortgage/loan accounts need an extra click to reach transaction history.
  // Wait for page to fully render before checking — mortgage details load async.
  try {
    await page.locator('#lnk-transactions-viewAll').waitFor({ state: 'visible', timeout: 6_000 });
    await page.click('#lnk-transactions-viewAll');
    await page.waitForLoadState('load');
    await page.waitForLoadState('networkidle');
  } catch {
    // Not a mortgage account — continue
  }

  // Detect UI type: transaction account (React) vs credit card/mortgage (ASP.NET)
  const isCreditCard = await page.locator('#cba_advanced_search_trigger').isVisible({ timeout: 4_000 }).catch(() => false);

  let download;
  mkdirSync(DL_DIR, { recursive: true });

  if (isCreditCard) {
    // ── Credit card flow ──
    await page.click('#cba_advanced_search_trigger', { timeout: 6_000 });
    await page.locator('#ctl00_BodyPlaceHolder_ddlDateRange_field').waitFor({ state: 'visible', timeout: 6_000 });

    // Select date range preset
    await page.selectOption('#ctl00_BodyPlaceHolder_ddlDateRange_field', getDateRangeValue(since));

    // Search — ASP.NET postback, wait for results or "no transactions" message
    await page.click('#ctl00_BodyPlaceHolder_lbSearch');
    await page.waitForLoadState('load');
    await page.waitForLoadState('networkidle');

    const gotResults = await Promise.race([
      page.locator('.export:not(.hidden) a.icon-export').waitFor({ state: 'visible', timeout: 15_000 }).then(() => true),
      page.locator('.divResultsMessage:not(.hidden)').waitFor({ state: 'visible', timeout: 15_000 }).then(() => false),
    ]).catch(() => false);

    if (!gotResults) {
      console.log('  → No transactions in this date range');
      await goHome(page);
      return null;
    }

    // Open export panel
    await page.locator('.export:not(.hidden) a.icon-export').click({ timeout: 6_000 });
    await page.waitForSelector('#ctl00_CustomFooterContentPlaceHolder_ddlExportType1_field', { timeout: 6_000 });

    // Select CSV format
    await page.selectOption('#ctl00_CustomFooterContentPlaceHolder_ddlExportType1_field', 'CSV');

    // Download
    try {
      [download] = await Promise.all([
        page.waitForEvent('download', { timeout: 20_000 }),
        page.click('#ctl00_CustomFooterContentPlaceHolder_lbExport1'),
      ]);
    } catch {
      console.warn('  ⚠ Download did not start — credit card export may have changed');
      await goHome(page);
      return null;
    }
  } else {
    // ── Transaction account flow ──
    await page.click('#date-filter-bubble', { timeout: 6_000 });
    await page.waitForSelector('#date-picker-start-date-input', { timeout: 6_000 });

    const today = new Date().toISOString().slice(0, 10);
    await page.fill('#date-picker-start-date-input', toAusDate(since));
    await page.fill('#date-picker-end-date-input', toAusDate(today));

    await page.click('#date-filter-modal-submit-btn');
    await page.waitForLoadState('networkidle');
    await page.waitForTimeout(2_000);

    // Wait for either export button or zero-results message
    const hasTransactions = await Promise.race([
      page.locator('#export-link').waitFor({ state: 'visible', timeout: 15_000 }).then(() => true),
      page.locator('.transaction-list-top strong:has-text("0 transactions found")').waitFor({ state: 'visible', timeout: 15_000 }).then(() => false),
    ]).catch(() => false);

    if (!hasTransactions) {
      console.log('  → No transactions in this date range');
      await goHome(page);
      return null;
    }

    await page.click('#export-link', { timeout: 6_000 });
    await page.waitForSelector('label[for="export-format-type-CSV"]', { timeout: 6_000 });

    await page.click('label[for="export-format-type-CSV"]');

    try {
      [download] = await Promise.all([
        page.waitForEvent('download', { timeout: 20_000 }),
        page.click('#txnListExport-submit-btn'),
      ]);
    } catch {
      console.warn('  ⚠ Download did not start — export modal may have changed');
      await goHome(page);
      return null;
    }
  }

  const filePath = `${DL_DIR}/${download.suggestedFilename()}`;
  await download.saveAs(filePath);
  const content = readFileSync(filePath, 'utf8');
  unlinkSync(filePath);

  await goHome(page);

  return content;
}

// ─────────────────────────────────────────────────────────────────────────────
// Main
// ─────────────────────────────────────────────────────────────────────────────

async function main() {
  mkdirSync(STATE_DIR,  { recursive: true });
  mkdirSync(DL_DIR,     { recursive: true });

  const since = getSinceDate();
  const mode  = HEADLESS ? 'headless' : 'headful';
  console.log(`\nLunchSync — syncing since ${since} (${mode})\n`);
  if (DRY_RUN) console.log('★ DRY RUN — parsing & signing only; nothing is sent and the sync date is not advanced\n');

  // Ephemeral, in-memory browser — no profile is written to disk, so no bank
  // session, cookies, or saved-login data survive the run. CommBank ties auth
  // to session cookies that die on browser close anyway, so persisting bought
  // nothing but leftover crumbs. Every run logs in fresh.
  const browser = await chromium.launch({
    headless: HEADLESS,
    args: ['--disable-blink-features=AutomationControlled'],
  });

  const context = await browser.newContext({ acceptDownloads: true });
  const page = await context.newPage();

  try {
    await page.goto('https://www.netbank.com.au/');
    await page.waitForLoadState('networkidle');

    // Fresh context every run, so this is effectively always a login.
    if (!await isLoggedIn(page)) {
      await login(page);
    } else {
      console.log('✓  Session active\n');
    }

    for (const [accountName, assetId] of Object.entries(ACCOUNTS)) {
      console.log(`[${accountName}]`);
      const csv = await exportAccountCsv(page, accountName, since);
      if (!csv) { console.log(); continue; }

      const transactions = parseCommBankCsv(csv, assetId);

      if (DRY_RUN) {
        previewTransactions(transactions, PREVIEW_LIMIT);
      } else if (transactions.length) {
        await pushTransactions(transactions);
      } else {
        console.log('  → No new transactions');
      }
      console.log();
    }

    if (DRY_RUN) {
      console.log('✓  Dry run complete — nothing sent, sync date unchanged');
    } else {
      saveSyncTime();
      console.log('✓  Sync complete');
    }

  } catch (err) {
    console.error('\n✗  Sync failed:', err.message);
    process.exit(1);
  } finally {
    if (HEADLESS) {
      await browser.close();
    } else {
      console.log('Browser left open — close it manually when done.');
    }
  }
}

main();
