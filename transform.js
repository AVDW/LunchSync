// ─────────────────────────────────────────────────────────────────────────────
// Pure CommBank-CSV → Lunch Money v2 transformation helpers.
//
// No I/O, no browser, no env, no process.exit — everything here is a pure
// function so it can be unit-tested in isolation (see transform.test.js).
// ─────────────────────────────────────────────────────────────────────────────

// DD/MM/YYYY → YYYY-MM-DD
export function parseAusDate(str) {
  const [d, m, y] = str.split('/');
  if (!d || !m || !y) return null;
  return `${y}-${m.padStart(2, '0')}-${d.padStart(2, '0')}`;
}

// YYYY-MM-DD → DD/MM/YYYY
export function toAusDate(iso) {
  const [y, m, d] = iso.split('-');
  return `${d}/${m}/${y}`;
}

// Parse a CSV line respecting quoted fields (RFC 4180)
export function parseCsvLine(line) {
  const fields = [];
  let i = 0;
  while (i < line.length) {
    if (line[i] === '"') {
      let field = '';
      i++; // skip opening quote
      while (i < line.length) {
        if (line[i] === '"' && line[i + 1] === '"') {
          field += '"';
          i += 2;
        } else if (line[i] === '"') {
          i++; // skip closing quote
          break;
        } else {
          field += line[i];
          i++;
        }
      }
      fields.push(field);
      if (line[i] === ',') i++; // skip delimiter
    } else {
      const next = line.indexOf(',', i);
      if (next === -1) {
        fields.push(line.slice(i).trim());
        break;
      }
      fields.push(line.slice(i, next).trim());
      i = next + 1;
    }
  }
  return fields;
}

// ─────────────────────────────────────────────────────────────────────────────
// Sign convention — THE single place the amount sign is touched.
//
// CommBank NetBank CSV exposes only a signed `Amount` column (Date, Amount,
// Description, Balance) — there is no explicit debit/credit field, so the sign
// is the only directional signal the source gives us:
//     CBA:  money OUT (debit/spend)  = NEGATIVE
//           money IN  (credit/income) = POSITIVE
//
// Lunch Money v2 uses the opposite, fixed convention (and has no
// `debit_as_negative` flag, so we must set the sign ourselves):
//     v2:   debit  (spend / money out)  = POSITIVE
//           credit (income / money in)  = NEGATIVE
//
// The mapping is therefore a straight negation. This function is the ONE place
// it happens — nothing upstream or downstream may flip the sign again.
export function toV2Amount(cbaAmount) {
  const v2 = -cbaAmount;
  return v2 === 0 ? 0 : v2; // normalise -0 → 0 so we never emit "-0"
}

// Recover the raw (CBA-signed) amount embedded in an external_id produced by
// parseCommBankCsv. Format: `cba-<assetId>-<YYYY-MM-DD>-<rawAmount>-<description>[-<n>]`.
// Returns the raw amount as a number, or null if the id isn't ours / unparseable.
// Used by the one-off sign-fix tool to recompute the correct v2 amount for rows
// already in Lunch Money, without re-fetching the bank.
export function rawAmountFromExternalId(externalId) {
  const m = /^cba-\d+-\d{4}-\d{2}-\d{2}-(-?\d+(?:\.\d+)?)-/.exec(externalId || '');
  return m ? parseFloat(m[1]) : null;
}

// CommBank CSV columns: Date, Amount, Description, Balance  (dates DD/MM/YYYY)
//
// Returns Lunch Money v2 insert objects. `amount` is already v2-signed via
// toV2Amount(); `external_id` deliberately keys off the RAW CBA amount so it
// stays byte-stable across runs (and against rows imported before this fix) —
// changing the id would defeat server-side dedup and re-insert corrected rows.
export function parseCommBankCsv(content, assetId) {
  const lines = content.replace(/^\uFEFF/, '').trim().split('\n');  // strip BOM
  const transactions = [];
  const idCounts = new Map();

  for (const line of lines) {
    const cols = parseCsvLine(line);
    if (cols.length < 3 || !cols[0] || cols[0].toLowerCase() === 'date') continue;

    const [dateStr, amountStr, description] = cols;
    const date = parseAusDate(dateStr);
    if (!date) continue;

    const cbaAmount = parseFloat(amountStr.replace(/,/g, ''));
    if (isNaN(cbaAmount)) continue;

    // Disambiguate duplicate keys (e.g. two coffees at same cafe on same day).
    // Keyed on the RAW amount so the id is stable across runs — see note above.
    const baseKey = `cba-${assetId}-${date}-${cbaAmount}-${description.slice(0, 30)}`;
    const count = (idCounts.get(baseKey) ?? 0) + 1;
    idCounts.set(baseKey, count);
    const externalId = count > 1 ? `${baseKey}-${count}` : baseKey;

    transactions.push({
      date,
      amount: String(toV2Amount(cbaAmount)),  // CBA → v2 sign flip, done exactly once
      currency: 'aud',
      payee: description,
      manual_account_id: assetId,
      status: 'unreviewed',
      external_id: externalId,
    });
  }

  return transactions;
}
