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

// Pause this many ms before every browser action so a headful run is followable
// by eye. 0 = full speed. Set via SLOWMO=500 (or use `npm run sync:watch`).
const SLOWMO       = Number(process.env.SLOWMO) || 0;

// Ask Lunch Money to auto-categorise imports with your transaction rules. Default
// on. Set APPLY_RULES=false to bypass — useful if a malformed rule (e.g. one
// pointing at an archived category) makes the v2 insert endpoint 500.
const APPLY_RULES  = process.env.APPLY_RULES !== 'false';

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
  // Manual override for one-off backfills, e.g. SINCE=2026-03-14 npm run sync.
  // Dedup pre-filtering makes re-pulling an overlapping range safe.
  if (process.env.SINCE) return process.env.SINCE;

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

// Collect the external_ids already present for an account in [since, today].
// We pre-filter against these before inserting: v2's server-side dedup throws a
// 500 ("_transactions.filter is not a function") when certain already-imported
// rows are re-sent, so the only safe path is to never re-send them.
async function getExistingExternalIds(assetId, since) {
  const ids = new Set();
  const today = new Date().toISOString().slice(0, 10);
  const limit = 500;
  for (let offset = 0; ; ) {
    const params = new URLSearchParams({
      manual_account_id: String(assetId),
      start_date: since,
      end_date: today,
      limit: String(limit),
      offset: String(offset),
    });
    const res = await fetch(`${LM_API}/transactions?${params}`, { headers: lmHeaders });
    if (!res.ok) throw new Error(`LM API error ${res.status}: ${await res.text()}`);
    const { transactions = [], has_more } = await res.json();
    for (const t of transactions) if (t.external_id) ids.add(t.external_id);
    if (!has_more || transactions.length === 0) break;
    offset += transactions.length;
  }
  return ids;
}

async function postTransactions(batch, applyRules) {
  return fetch(`${LM_API}/transactions`, {
    method: 'POST',
    headers: lmHeaders,
    body: JSON.stringify({ transactions: batch, apply_rules: applyRules }),
  });
}

async function pushTransactions(transactions) {
  if (!transactions.length) return;
  // v2 deduplicates on (external_id, manual_account_id) server-side, so we can
  // safely re-send overlapping days — existing transactions come back in
  // `skipped_duplicates` instead of being inserted again. v2 also caps a single
  // insert at 500, so send in chunks.
  const CHUNK = 500;
  let inserted = 0, skipped = 0, ruleFallback = false;

  for (let i = 0; i < transactions.length; i += CHUNK) {
    const batch = transactions.slice(i, i + CHUNK);

    let res = await postTransactions(batch, APPLY_RULES);

    // Lunch Money's v2 insert can 500 ("_transactions.filter is not a function")
    // while applying a malformed rule (e.g. one pointing at an archived category).
    // Retry the batch once WITHOUT rules so the import still lands — uncategorised,
    // with a loud warning — rather than losing the whole account.
    if (!res.ok && res.status === 500 && APPLY_RULES) {
      ruleFallback = true;
      res = await postTransactions(batch, false);
    }

    if (!res.ok) {
      const body = await res.text();
      // Dump the offending batch (downloads/ is gitignored) so the bad row is findable.
      const dump = `${DL_DIR}/failed-batch-${Date.now()}.json`;
      try { writeFileSync(dump, JSON.stringify(batch, null, 2)); } catch { /* best effort */ }
      throw new Error(`LM API error ${res.status}: ${body} — batch dumped to ${dump}`);
    }

    const result = await res.json();
    inserted += result.transactions?.length ?? 0;
    skipped  += result.skipped_duplicates?.length ?? 0;
  }

  console.log(`  → Sent ${transactions.length}, inserted ${inserted} new` +
              (skipped ? `, skipped ${skipped} already-imported` : '') +
              (ruleFallback ? '  (⚠ apply_rules failed server-side — imported WITHOUT rules)' : ''));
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

// Return the first VISIBLE element matching a locator, or null. CBA renders the
// export control more than once (inline + sticky footer) with only one visible,
// so .first() can land on a hidden copy — we must pick the visible one explicitly.
async function firstVisible(locator) {
  const n = await locator.count().catch(() => 0);
  for (let i = 0; i < n; i++) {
    const el = locator.nth(i);
    if (await el.isVisible().catch(() => false)) return el;
  }
  return null;
}

// CBA's card/mortgage advanced search ("Choose dates") only allows dates within
// roughly the last 2 years and validates the From date against that bound — an
// out-of-range value is rejected and silently yields "no transactions". Clamp the
// start date to stay just inside the window (1-day margin for clock/boundary slack).
function clampToCbaHistory(since) {
  const min = new Date();
  min.setFullYear(min.getFullYear() - 2);
  min.setDate(min.getDate() + 1);
  const minIso = min.toISOString().slice(0, 10);
  return since < minIso ? minIso : since;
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
    // ── Credit card / mortgage flow (ASP.NET advanced search) ──
    await page.click('#cba_advanced_search_trigger', { timeout: 6_000 });

    // Flip the date filter from the "Time period" presets to explicit "Choose dates".
    // Clicking the label fires CBA's RadioSwitchCallBack, which reveals the From/To
    // inputs (#choose_date_by_input) — so wait for the From field before filling.
    await page.click('#ctl00_BodyPlaceHolder_radioSwitchDateRange_field_1_label', { timeout: 6_000 });
    await page.locator('#ctl00_BodyPlaceHolder_fromCalTxtBox_field').waitFor({ state: 'visible', timeout: 6_000 });

    const today    = new Date().toISOString().slice(0, 10);
    const fromDate = clampToCbaHistory(since);   // keep inside CBA's ~2-year limit

    // Fill the dd/mm/yyyy text boxes; Escape dismisses the jQuery-UI datepicker
    // popover that opens on focus so it can't swallow the next interaction.
    await page.fill('#ctl00_BodyPlaceHolder_fromCalTxtBox_field', toAusDate(fromDate));
    await page.keyboard.press('Escape');
    await page.fill('#ctl00_BodyPlaceHolder_toCalTxtBox_field', toAusDate(today));
    await page.keyboard.press('Escape');

    // Search — ASP.NET postback. A single waitFor() here is unreliable: the export
    // selector can match multiple nodes (strict-mode throw) and the postback can
    // re-render mid-wait (context destroyed) — both throw *immediately*, masquerading
    // as a fast "timeout". So poll instead, with error-safe isVisible() on .first()
    // locators. Prefer the export icon (results present); only trust "empty" once the
    // no-results message has stayed visible for several consecutive polls with no icon.
    await page.click('#ctl00_BodyPlaceHolder_lbSearch');
    await page.waitForLoadState('load').catch(() => {});
    await page.waitForLoadState('networkidle').catch(() => {});

    const exportIcons = page.locator('.export a.icon-export');     // CBA renders >1
    const noResults   = page.locator('.divResultsMessage');
    const RESULTS_TIMEOUT = 60_000;
    const EMPTY_CONFIRM   = 5;          // ~5 consecutive empty polls before trusting it
    const deadline        = Date.now() + RESULTS_TIMEOUT;

    let exportLink = null, emptyStreak = 0;
    while (Date.now() < deadline) {
      exportLink = await firstVisible(exportIcons);
      if (exportLink) break;
      emptyStreak = (await firstVisible(noResults)) ? emptyStreak + 1 : 0;
      if (emptyStreak >= EMPTY_CONFIRM) break;
      await page.waitForTimeout(1_000);
    }

    if (!exportLink) {
      console.log(emptyStreak >= EMPTY_CONFIRM
        ? '  → No transactions in this date range'
        : `  ⚠ Results did not load within ${RESULTS_TIMEOUT / 1000}s — skipping this account`);
      await goHome(page);
      return null;
    }

    // Open export panel (click the visible export control we just found)
    await exportLink.click({ timeout: 6_000 });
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
  console.log(`\nLunchSync — syncing since ${since} (${mode}${APPLY_RULES ? '' : ', rules off'})\n`);
  if (DRY_RUN) console.log('★ DRY RUN — parsing & signing only; nothing is sent and the sync date is not advanced\n');

  // Ephemeral, in-memory browser — no profile is written to disk, so no bank
  // session, cookies, or saved-login data survive the run. CommBank ties auth
  // to session cookies that die on browser close anyway, so persisting bought
  // nothing but leftover crumbs. Every run logs in fresh.
  const browser = await chromium.launch({
    headless: HEADLESS,
    slowMo: SLOWMO,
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

    let hadErrors = false;
    for (const [accountName, assetId] of Object.entries(ACCOUNTS)) {
      console.log(`[${accountName}]`);
      try {
        const csv = await exportAccountCsv(page, accountName, since);
        if (!csv) { console.log(); continue; }

        const parsed = parseCommBankCsv(csv, assetId);

        if (DRY_RUN) {
          previewTransactions(parsed, PREVIEW_LIMIT);
        } else {
          // Pre-filter against rows already in Lunch Money — re-sending them trips
          // a v2 server-side dedup bug (500), so only POST genuinely new ones.
          const existing = await getExistingExternalIds(assetId, since);
          const toSend = parsed.filter(t => !existing.has(t.external_id));
          const dupes  = parsed.length - toSend.length;
          if (toSend.length) {
            await pushTransactions(toSend);
            if (dupes) console.log(`  (${dupes} already in Lunch Money, not re-sent)`);
          } else {
            console.log(`  → No new transactions${dupes ? ` (${dupes} already imported)` : ''}`);
          }
        }
      } catch (err) {
        // Keep going — one account's failure shouldn't abort the others.
        hadErrors = true;
        console.error(`  ✗ ${accountName} failed: ${err.message}`);
      }
      console.log();
    }

    if (DRY_RUN) {
      console.log('✓  Dry run complete — nothing sent, sync date unchanged');
    } else if (hadErrors) {
      // Don't advance the sync date, so failed accounts are retried in full next
      // run (dedup makes re-sending the succeeded ones a no-op).
      console.log('⚠  Sync finished with errors — sync date NOT advanced; rerun to retry the failed accounts');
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
