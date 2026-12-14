function doGet() {
  // 1. Create a template instead of a static output
  var template = HtmlService.createTemplateFromFile("PaymentEntry");
  
  // 2. Get the email of the person currently opening the portal
  var currentUser = Session.getActiveUser().getEmail();
  
  // 3. Pass that email into the HTML template variable 'userEmail'
  template.userEmail = currentUser;
  
  // 4. Build the page, set your title, and allow it to render in the iframe
  return template.evaluate()
    .setTitle("JO Payment Entry")
    .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL);
}

// >>> RUN THIS ONCE from the editor: pick authorizeScreenshotReading in the function list at the top, press Run, then Allow.
// It approves the Google Drive access used by screenshot reading (Find match) and pasted note pictures.
function authorizeScreenshotReading() {
  Drive.Files.list({ pageSize: 1, fields: "files(id)" });
  Logger.log("Screenshot reading is authorized.");
  return "Screenshot reading is authorized.";
}

// ✅ Customer names from "Freebie" col E (Unique Corrected Names) - UNIQUE list.
// De-duplicates ignoring case and extra spaces (keeps the first spelling seen),
// and skips the column header and stray numeric cells (e.g. the unique-count total).
// Cached 30 min (Freebie is a heavy file); the "Refresh Customer List" button clears the cache.
function getCustomerList() {
  const cached = cacheGetBig_("jo_customers_v1");
  if (cached) return cached;

  const ss = SpreadsheetApp.openById("1lgYM5Vi5Atkn2mB28ONnvWVXzNNBTOkCrD2OeSec-bA");
  const sheet = ss.getSheetByName("Freebie");
  const data = sheet.getRange("E2:E").getValues().flat();
  const seen = {};
  const out = [];
  data.forEach(function(v) {
    if (typeof v === "number") return;                       // stray counts/totals
    const name = String(v == null ? "" : v).trim();
    if (!name || /^unique correc/i.test(name)) return;       // blanks + header cell
    const key = normName_(name);
    if (seen[key]) return;
    seen[key] = true;
    out.push(name);
  });
  out.sort(function(a, b) { return a.localeCompare(b); });
  cachePutBig_("jo_customers_v1", out, 1800);
  return out;
}

// ✅ (Legacy) bulk JO records A:F - no longer used by the portal; see getUnreportedJOsForCustomer / searchUnreportedJOs
function getJOCacheRecords() {
  const ss = SpreadsheetApp.openById("1PHoO3BshSXkv7ExXPiT3DfpTLADzCbSp3Aa0qkZT8W0");
  const sheet = ss.getSheetByName("Unreported");

  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return [];
  const range = sheet.getRange(2, 1, lastRow - 1, 6);
  const values = range.getValues();
  const filtered = values
    .filter(r => String(r[1]).trim() !== "") // only keep rows with JOR
    .map(r => {
      const colA = r[0] instanceof Date
        ? Utilities.formatDate(r[0], Session.getScriptTimeZone(), "MM/dd/yyyy")
        : String(r[0]).trim();

      const colB = String(r[1]).trim();
      const colC = String(r[2]).trim();
      const colD = r[3];
      const colE = String(r[4]).trim();
      const colF = r[5] 
        instanceof Date
        ? Utilities.formatDate(r[5], Session.getScriptTimeZone(), "yyyy-MM-dd HH:mm:ss")
        : String(r[5]).trim();

      return [colA, colB, colC, colD, colE, colF];
    });
  return filtered;
}

// ============================================================
// JO LOOKUP - direct query: UNPAID-in-POS JOs (+ optionally recently paid ones)
// Source: "Unreported" sheet (LavarPOSRaw) columns AA:AG =
//   [Date, JOR, CustomerNameR, TOTAL AMOUNT, PAYMENT METHOD, DATE PAID, Reported]
// A JO is "unpaid in POS" when DATE PAID still holds the POS marker "[UNPAID]".
//
// SPEED: the parsed rows (10 min) and the CorrectedNames pairs (6 h) are kept in
// CacheService, so most searches never open the spreadsheets. Dates are formatted
// only for the rows actually returned, not for all ~10,000 rows.
// ============================================================

// Normalizes a name for comparison: trim, collapse spaces, lowercase
function normName_(s) {
  return String(s == null ? "" : s).replace(/\s+/g, " ").trim().toLowerCase();
}

// True when the DATE PAID cell still carries the POS "[UNPAID]" marker
function isUnpaidInPos_(datePaid) {
  return /^\[?\s*unpaid\s*\]?$/i.test(String(datePaid == null ? "" : datePaid).trim());
}

// ---- chunked CacheService helpers (a single cache value is limited to 100 KB) ----
function cachePutBig_(key, obj, ttlSec) {
  try {
    const json = JSON.stringify(obj);
    const CH = 30000;                       // 30k chars (<= 90 KB even at 3 bytes/char)
    const n = Math.ceil(json.length / CH);
    const items = {};
    for (let i = 0; i < n; i++) items[key + ":" + i] = json.substr(i * CH, CH);
    items[key + ":n"] = String(n);
    CacheService.getScriptCache().putAll(items, ttlSec);
  } catch (e) { Logger.log("cachePutBig_ failed for " + key + ": " + e); }
}

function cacheGetBig_(key) {
  try {
    const cache = CacheService.getScriptCache();
    const n = parseInt(cache.get(key + ":n"), 10);
    if (!n) return null;
    const keys = [];
    for (let i = 0; i < n; i++) keys.push(key + ":" + i);
    const got = cache.getAll(keys);
    let json = "";
    for (let i = 0; i < n; i++) {
      const part = got[key + ":" + i];
      if (part == null) return null;       // a chunk expired / was evicted -> treat as a miss
      json += part;
    }
    return JSON.parse(json);
  } catch (e) { return null; }
}

function cacheRemoveBig_(key) {
  try {
    const cache = CacheService.getScriptCache();
    const n = parseInt(cache.get(key + ":n"), 10) || 0;
    const keys = [key + ":n"];
    for (let i = 0; i < n; i++) keys.push(key + ":" + i);
    cache.removeAll(keys);
  } catch (e) { /* ignore */ }
}

/** Called by the portal's "Refresh Customer List" button: forces the next lookups to re-read the sheets. */
function clearJOLookupCache() {
  cacheRemoveBig_("jo_rows_v1");
  cacheRemoveBig_("jo_names_v1");
  cacheRemoveBig_("jo_customers_v1");
  return true;
}

/** Called once when the portal opens so the first real search is already fast. */
function warmJOLookupCache() {
  readUnreportedRows_();
  getCorrectedNamePairs_();
  return true;
}

// CorrectedNames table (Freebie file): B = Original (raw POS name), C = Corrected.
// Returns [[normOriginal, normCorrected], ...]  (cached 6 h - Freebie is a heavy file)
function getCorrectedNamePairs_() {
  const cached = cacheGetBig_("jo_names_v1");
  if (cached) return cached;

  const sheet = SpreadsheetApp.openById("1lgYM5Vi5Atkn2mB28ONnvWVXzNNBTOkCrD2OeSec-bA")
    .getSheetByName("CorrectedNames");
  let pairs = [];
  if (sheet) {
    const lastRow = sheet.getLastRow();
    if (lastRow >= 2) {
      pairs = sheet.getRange(1, 2, lastRow, 2).getValues()
        .map(function(r) { return [normName_(r[0]), normName_(r[1])]; })
        .filter(function(p) { return p[0] && p[1]; });
    }
  }
  cachePutBig_("jo_names_v1", pairs, 21600);
  return pairs;
}

// Packed row layout (compact so it fits the cache):
// [0 ts, 1 paidTs, 2 jo, 3 customer, 4 total, 5 method, 6 datePaidRaw, 7 reported, 8 unpaid(1/0), 9 dateRaw]
function unpackRow_(a) {
  return { ts: a[0], paidTs: a[1], jo: a[2], customer: a[3], cn: normName_(a[3]), total: a[4],
           method: a[5], datePaidRaw: a[6], reported: a[7], unpaid: a[8] === 1, dateRaw: a[9] };
}

// Reads Unreported AA:AG (cache first, sheet on a miss) and returns one object per row that has a JOR#
function readUnreportedRows_() {
  const t0 = Date.now();
  let packed = cacheGetBig_("jo_rows_v1");
  let source = "cache";

  if (!packed) {
    source = "sheet";
    packed = [];
    const sheet = SpreadsheetApp.openById("1PHoO3BshSXkv7ExXPiT3DfpTLADzCbSp3Aa0qkZT8W0")
      .getSheetByName("Unreported");
    const lastRow = sheet.getLastRow();
    if (lastRow >= 2) {
      const values = sheet.getRange(2, 27, lastRow - 1, 7).getValues(); // AA (col 27) .. AG
      for (let i = 0; i < values.length; i++) {
        const r = values[i];
        const jo = String(r[1] == null ? "" : r[1]).trim();
        if (!jo) continue;
        const d = r[0], paid = r[5];
        const paidIsDate = paid instanceof Date;
        const unpaid = isUnpaidInPos_(paid);
        let paidTs = 0; // when POS marked it paid (0 = unknown / still unpaid)
        if (paidIsDate) paidTs = paid.getTime();
        else if (!unpaid && String(paid == null ? "" : paid).trim()) {
          const paidStr = String(paid).trim();
          // Extract just the date part (e.g., "9/14/2026" from "9/14/2026 cash")
          const dateMatch = paidStr.match(/(\d{1,2}[\/\-]\d{1,2}[\/\-]\d{2,4}|\d{4}[\/\-]\d{1,2}[\/\-]\d{1,2})/);
          const p = Date.parse(dateMatch ? dateMatch[0] : paidStr);
          if (!isNaN(p)) paidTs = p;
        }
        packed.push([
          d instanceof Date ? d.getTime() : 0,
          paidTs,
          jo,
          String(r[2] == null ? "" : r[2]).trim(),
          r[3],
          String(r[4] == null ? "" : r[4]).trim(),
          paidIsDate ? "" : String(paid == null ? "" : paid).trim(),
          String(r[6] == null ? "" : r[6]).trim(),
          unpaid ? 1 : 0,
          d instanceof Date ? "" : String(d == null ? "" : d).trim()
        ]);
      }
    }
    cachePutBig_("jo_rows_v1", packed, 600);
  }

  Logger.log("JO rows: " + packed.length + " from " + source + " in " + (Date.now() - t0) + " ms");
  return packed.map(unpackRow_);
}

// Keeps the UNPAID matches (newest first) and, when paidMonths > 0, also JOs that POS marked PAID
// within the last paidMonths months (listed after the unpaid ones, newest payment first).
// hiddenCount = matching JOs left out (paid earlier than the window, or paid when paidMonths = 0).
function filterJORows_(rows, matchFn, limit, paidMonths) {
  const matched = rows.filter(matchFn);
  const unpaid = matched.filter(function(r) { return r.unpaid; })
                        .sort(function(a, b) { return b.ts - a.ts; });
  let paid = [];
  if (paidMonths > 0) {
    const c = new Date();
    c.setMonth(c.getMonth() - paidMonths);
    const cutoff = c.getTime();
    paid = matched.filter(function(r) { return !r.unpaid && r.paidTs >= cutoff; })
                  .sort(function(a, b) { return b.paidTs - a.paidTs; });
  }
  const all = unpaid.concat(paid);
  const cut = limit ? all.slice(0, limit) : all;
  const tz = Session.getScriptTimeZone();
  return {
    rows: cut.map(function(r) {
      const dateStr = r.dateRaw || (r.ts ? Utilities.formatDate(new Date(r.ts), tz, "MM/dd/yyyy") : "");
      const datePaid = (r.paidTs && !r.datePaidRaw)
        ? Utilities.formatDate(new Date(r.paidTs), tz, "yyyy-MM-dd HH:mm:ss")
        : r.datePaidRaw;
      return [dateStr, r.jo, r.customer, r.total, r.method, datePaid, r.reported, r.unpaid ? "UNPAID" : "PAID"];
    }),
    hiddenCount: matched.length - all.length,
    truncated: !!(limit && all.length > limit)
  };
}

/**
 * Entry tab (Old JO / New Load): UNPAID JOs for the selected customer.
 * Optional paidMonths (> 0) also includes JOs POS marked paid within that many months (used by the Select modal).
 * The dropdown holds CORRECTED names while Unreported holds the RAW POS name,
 * so we also match every raw name that the CorrectedNames table maps to this customer.
 * @returns {{rows: Array<Array>, hiddenCount: number, truncated: boolean}}
 */
function getUnreportedJOsForCustomer(customerName, paidMonths) {
  const t0 = Date.now();
  const target = normName_(customerName);
  if (!target) return { rows: [], hiddenCount: 0, truncated: false };

  const names = {};
  names[target] = true;
  getCorrectedNamePairs_().forEach(function(p) { if (p[1] === target) names[p[0]] = true; });

  const res = filterJORows_(readUnreportedRows_(), function(r) {
    return names[r.cn] === true;
  }, 0, paidMonths);
  Logger.log("getUnreportedJOsForCustomer('" + customerName + "') -> " + res.rows.length + " rows in " + (Date.now() - t0) + " ms");
  return res;
}

/**
 * Assign-JO modal: free-text search (customer name fragment or JO#).
 * @returns {{rows: Array<Array>, hiddenCount: number, truncated: boolean}}
 */
function searchUnreportedJOs(text, paidMonths) {
  const t0 = Date.now();
  const f = normName_(text);
  if (!f) return { rows: [], hiddenCount: 0, truncated: false };

  const rawNames = {};
  getCorrectedNamePairs_().forEach(function(p) { if (p[1].indexOf(f) !== -1) rawNames[p[0]] = true; });

  const res = filterJORows_(readUnreportedRows_(), function(r) {
    return r.cn.indexOf(f) !== -1 || rawNames[r.cn] === true || r.jo.toLowerCase().indexOf(f) !== -1;
  }, 300, paidMonths);
  Logger.log("searchUnreportedJOs('" + text + "') -> " + res.rows.length + " rows in " + (Date.now() - t0) + " ms");
  return res;
}

function submitJOPayment(payload) {
  // Generate a unique ID (UUID)
  const uniqueID = Utilities.getUuid();
  const ss = SpreadsheetApp.openById("1Z5AYTJe6GH0V5zF2-l0E48Oy9dwDezuVv-KTPc8GdH8"); // ✅ FIXED ID
  const sheet = ss.getSheetByName("Payments");
  // ✅ FIXED SHEET NAME

  const timestamp = new Date();
  const rowData = [
    timestamp,                      // 1. Timestamp
    payload.date || "",              // 2. Date
    payload.joNumber || "",          // 3. JO#
    payload.customerName || "",      // 4. Customer Name
    payload.amount || "",            // 5. Amount
    payload.comments || "",          // 6. Comments
    uniqueID                         // 7. UniqueID
  ];

  // --- START MODIFIED BLOCK ---
  if (payload.paymentType === "New Load") {
    // New Load specific submission to range R:Y (8 columns total)
    // Headers: Timestamp, Date, JO#, Customer Name, Amount, Comments, UniqueID, PayforNewLoad
    // The sheet starts at R (18th column)
    const newLoadRow = [
      timestamp,                      // R: Timestamp
      payload.date || "",              // S: Date
      payload.joNumber || "",          // T: JO#
      payload.customerName || "",      // U: Customer Name
      payload.amount || "",            // V: Amount
      payload.comments || "",          // W: Comments
      uniqueID,                        // X: UniqueID
      payload.paymentType              // Y: PayforNewLoad
    ];
    
    // Find the next empty row for the New Load range (R to Y)
    // We check the 'Date' column (S - index 19) for the next empty cell
    const dateColRange = sheet.getRange("S:S").getValues();
    let rowToInsert = sheet.getLastRow() + 1;
    for (let i = 1; i < dateColRange.length; i++) {
        if (!dateColRange[i][0]) {
            rowToInsert = i + 1;
            break;
        }
    }
    
    // R is the 18th column
    sheet.getRange(rowToInsert, 18, 1, 8).setValues([newLoadRow]);
    
    Logger.log(`✅ New Load Payment submitted to row ${rowToInsert} (R:Y).`);
    
  } else {
    // Existing submission logic to A:H
    sheet.appendRow([
      timestamp,                      // 1. Timestamp (A)
      payload.date || "",              // 2. Date (B)
      payload.paymentType || "",       // 3. Payment Type (C)
      payload.joNumber || "",          // 4. JO# (D)
      payload.customerName || "",      // 5. Customer Name (E)
      payload.amount || "",            // 6. Amount (F)
      payload.comments || "",          // 7. Comments (G)
      uniqueID                         // 8. UniqueID (H)
    ]);
    Logger.log(`✅ Standard Payment submitted to row ${sheet.getLastRow()} (A:H).`);
  }
  // --- END MODIFIED BLOCK ---
  
  return true;
}

// ✅ Fetch last 10 recent payments
function getRecentPayments() {
  const ss = SpreadsheetApp.openById("1Z5AYTJe6GH0V5zF2-l0E48Oy9dwDezuVv-KTPc8GdH8");
  const sheet = ss.getSheetByName("Payments");

  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return [];
  const startRow = Math.max(2, lastRow - 9);
  const numRows = lastRow - startRow + 1;

  return sheet.getRange(startRow, 1, numRows, 7).getValues().reverse();
}


function getPaymentsByDate(selectedDate) {
  const ss = SpreadsheetApp.openById("1Z5AYTJe6GH0V5zF2-l0E48Oy9dwDezuVv-KTPc8GdH8");
  const sheet = ss.getSheetByName("Payments");

  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return [];

  const target = selectedDate.trim();
  // 🚨 UPDATED: Retrieves 12 columns (A to L; L is Deletion Status)
  const data = sheet.getRange(2, 1, lastRow - 1, 12).getValues();
  
  // Filter the data based on column B date
  const filtered = data.filter(row => {
    const raw = row[1]; // column B (Date)
    if (!raw) return false;

    let cellDate = "";
    if (raw instanceof Date) {
      cellDate = Utilities.formatDate(raw, Session.getScriptTimeZone(), "yyyy-MM-dd");
    } else if (typeof raw === 'string') {
      cellDate = raw.trim();
    }
    return cellDate === target;
  });
  
  // 👇 NEW STEP: Convert ALL Date objects in the filtered rows to strings
  const formatted = filtered.map(row => {
    const timeZone = Session.getScriptTimeZone();
    
    // Column 0: Timestamp (format to string for transfer)
    const col0 = row[0] instanceof Date 
                  ? Utilities.formatDate(row[0], timeZone, "MM/dd/yyyy HH:mm") 
                  : String(row[0] || "");
   
    // Column 1: Date (already validated as yyyy-MM-dd string or Date object in filter)
    const col1 = row[1] instanceof Date 
                  ? Utilities.formatDate(row[1], timeZone, "yyyy-MM-dd") 
                  : String(row[1] || "");
                  
    // Columns 2-7 are already strings or numbers, but ensure all are simple types:
    const col2 = String(row[2] || ""); // Payment Type
    const col3 = String(row[3] || ""); // JO#
    const col4 = String(row[4] || ""); // Customer Name
    const col5 = row[5];             // Amount (keep as number/string)
    const col6 = String(row[6] || ""); // Comments
    const col7 = String(row[7] || ""); // UniqueID
    
    // Column 8: EAU (Index 8 of the retrieved array)
    const col8 = row[8];
    // Receipts is column J, index 9
    const col9 = String(row[9] || "");
    // Column K: POS Paid (Index 10)
    const col10 = String(row[10] || "");
    // Column L: Deletion Status (Index 11)
    const col11 = String(row[11] || "");
    
    // Return 12 columns now
    return [col0, col1, col2, col3, col4, col5, col6, col7, col8, col9, col10, col11];
  });
  
  Logger.log(`✅ Found and FORMATTED ${formatted.length} rows for ${selectedDate}`);
  return formatted.reverse();
}

/**
 * Updates an existing expense record based on the permanent UniqueID.
 * * @param {object} expensePayload - Contains { date, purpose, amount, idToTrack (UniqueID) }.
 * @returns {object} - Returns the UniqueID.
 */
function updateExistingExpense(expensePayload) {
  const SPREADSHEET_ID = "1Z5AYTJe6GH0V5zF2-l0E48Oy9dwDezuVv-KTPc8GdH8";
  const SHEET_NAME = "ExpenseDetails";
  const sheet = SpreadsheetApp.openById(SPREADSHEET_ID).getSheetByName(SHEET_NAME);
  
  if (!sheet) {
    throw new Error("Sheet 'ExpenseDetails' not found.");
  }
  
  const { date, purpose, amount, idToTrack } = expensePayload;
  const expenseAmount = parseFloat(amount);
  // Search in the UniqueID column (E), which holds the permanent ID after the first save
  const uniqueIDColumn = sheet.getRange("E:E").getValues();
  let foundRow = -1;
  
  // Start search from row 2 (index 1)
  for (let i = 1; i < uniqueIDColumn.length; i++) {
    // Check UniqueID (Column E) for a match with idToTrack
    if (uniqueIDColumn[i][0] === idToTrack) {
      foundRow = i + 1; // 1-based row number
      break;
    }
  }

  if (foundRow === -1) {
    // This should not happen if the client-side logic is correct
    throw new Error("Cannot find expense record to update with UniqueID: " + idToTrack);
  }

  // Update logic: Range is A:F (6 columns)
  const range = sheet.getRange(foundRow, 1, 1, 6);
  const existingValues = range.getValues()[0];
  
  const rowValues = [
    date, 
    purpose,
    expenseAmount,
    existingValues[3], // Keep existing Comments (D)
    existingValues[4], // Keep existing UniqueID (E)
    existingValues[5]  // Keep existing TempID (F)
  ];
  range.setValues([rowValues]);
  Logger.log(`Updated existing expense record for UniqueID: ${idToTrack} at row ${foundRow}`);
  // Return the UniqueID for success confirmation
  return { uniqueID: idToTrack };
}

/**
 * Retrieves and filters expense records from the "ExpenseDetails" sheet 
 * based on a specific date (Column A).
 *
 * @param {string} selectedDate - The date in "yyyy-MM-dd" format.
 * @returns {Array<Array<any>>} - An array of expense records, reverse-ordered, 
 * with all Date objects converted to strings.
 */
function getExpensesByDate(selectedDate) {
  
  // 1. Configuration and Setup
  const SPREADSHEET_ID = "1Z5AYTJe6GH0V5zF2-l0E48Oy9dwDezuVv-KTPc8GdH8"; // Your Sheet ID
  const SHEET_NAME = "ExpenseDetails";
  const ss = SpreadsheetApp.openById(SPREADSHEET_ID);
  const sheet = ss.getSheetByName(SHEET_NAME);
  if (!sheet) {
    Logger.log(`Sheet '${SHEET_NAME}' not found.`);
    return [];
  }

  const lastRow = sheet.getLastRow();
  // Check if there are any rows besides the header (row 1)
  if (lastRow < 2) return [];
  const target = selectedDate.trim();
  // We assume the ExpenseDetails sheet has 6 columns: 
  // [A: Date, B: ExpensePurpose, C: Amount, D: Comments, E: UniqueID, F: TempID]
  const data = sheet.getRange(2, 1, lastRow - 1, 6).getValues();
  // 2. Filter the data based on Column A (Date)
  const filtered = data.filter(row => {
    const raw = row[0]; // Column A (Date)
    if (!raw) return false;

    let cellDate = "";
    if (raw instanceof Date) {
      // Format the Date object to match the target string format "yyyy-MM-dd"
      cellDate = Utilities.formatDate(raw, Session.getScriptTimeZone(), "yyyy-MM-dd");
    } else if (typeof raw === 'string') {
      cellDate = raw.trim();
    }
 
    return cellDate === target;
  });

  // 3. Format ALL Date objects in the filtered rows to strings
  const formatted = filtered.map(row => {
    const timeZone = Session.getScriptTimeZone();
    
    // Column 0: Date (already validated as yyyy-MM-dd string or Date object in filter)
    const col0 = row[0] instanceof Date 
                ? Utilities.formatDate(row[0], timeZone, "yyyy-MM-dd") 
                : String(row[0] || "");
              
    // Columns 1-5 (Purpose, Amount, Comments, UniqueID, TempID)
    const col1 = String(row[1] || ""); // ExpensePurpose
    const col2 = row[2];             // Amount (keep as number/string)
    const col3 = String(row[3] || ""); // Comments
    const col4 = String(row[4] || ""); // UniqueID
    const col5 = String(row[5] || ""); // TempID
    
    // 
    return [col0, col1, col2, col3, col4, col5];
  });
  Logger.log(`✅ Found and FORMATTED ${formatted.length} expense rows for ${selectedDate}`);
  return formatted.reverse(); // Display most recent first
}

/**
 * Inserts a brand new expense record into the ExpenseDetails sheet.
 * This function should only be called when the expense is known to be new.
 *
 * @param {object} expensePayload - Contains { date, purpose, amount, tempID }.
 * @returns {object} - Returns the new permanent UniqueID and the TempID.
 */
function appendNewExpense(expensePayload) {
 
  // 1. Configuration (No change)
  const SPREADSHEET_ID = "1Z5AYTJe6GH0V5zF2-l0E48Oy9dwDezuVv-KTPc8GdH8"; // Your Sheet ID
  const SHEET_NAME = "ExpenseDetails";
  const sheet = SpreadsheetApp.openById(SPREADSHEET_ID).getSheetByName(SHEET_NAME);
  if (!sheet) {
    throw new Error("Sheet 'ExpenseDetails' not found.");
  }

  // 2. Extract data (tempID is now idToTrack)
  // The client sends the temporary ID as 'idToTrack'
  const { date, purpose, amount, idToTrack } = expensePayload;
  const expenseAmount = parseFloat(amount);
  
  // 3. Perform Insert (Append)
  const newUniqueID = Utilities.getUuid(); // Autogenerate UniqueID
  const newRow = [
    date,
    purpose,
    expenseAmount,
    "", // Comments (D)
    newUniqueID, // UniqueID (E)
    idToTrack // TempID (F) - CRITICAL for future updates to this row
  ];
  sheet.appendRow(newRow);
  Logger.log(`Inserted new expense record for TempID: ${idToTrack}`);

  // 4. Return new IDs (Return tempID as idToTrack)
  return { uniqueID: newUniqueID, tempID: idToTrack };
}

/**
 * Updates a specific cell (Amount, Comments, or EAU) for a payment record 
 * based on its UniqueID in the Payments sheet.
 *
 * @param {Object} payload - Object containing uniqueID, columnKey, and newValue.
 * @returns {boolean} True if update is successful.
 */
function updateJOPayment(payload) {
  const ss = SpreadsheetApp.openById("1Z5AYTJe6GH0V5zF2-l0E48Oy9dwDezuVv-KTPc8GdH8");
  const sheet = ss.getSheetByName("Payments");
  const data = sheet.getDataRange().getValues();
  const { uniqueID, columnKey, newValue } = payload;
  
  // 1. Determine Column Indices
  const headers = data[0];
  const uniqueIDColumnIndex = headers.indexOf('UniqueID');
  let columnToUpdateIndex = headers.indexOf(columnKey);

  // NOTE: Assuming 'EAU' is a header, and 'Receipts' is a header if used.
  if (columnKey === 'Receipts') {
    columnToUpdateIndex = headers.indexOf('Receipts');
  }
  
  if (uniqueIDColumnIndex === -1 || columnToUpdateIndex === -1) {
    throw new Error(`Invalid column key or 'UniqueID' header not found. Headers: ${headers.join(', ')}`);
  }
  
  // 2. Loop and Find Row by UniqueID
  // Start loop from the first data row (i = 1)
  for (let i = 1; i < data.length; i++) {
    const currentUniqueID = String(data[i][uniqueIDColumnIndex]).trim();
    if (currentUniqueID === String(uniqueID).trim()) {
      // Row found: i is the 0-indexed row number.
      // We need i+1 for A1 row number.
      const rowNum = i + 1;
      // 3. Set the New Value
      // Use columnToUpdateIndex + 1 to convert 0-indexed column to 1-based column for getRange()
      const rangeToUpdate = sheet.getRange(rowNum, columnToUpdateIndex + 1);
      let finalValue = newValue;
      
      // If updating Amount, convert to number if possible
      if (columnKey === 'Amount') {
        const numValue = parseFloat(newValue);
        finalValue = isNaN(numValue) ? newValue : numValue;
      }
      
      // If updating 'EAU' (checkbox), convert client boolean to string "TRUE" or empty string ""
      if (columnKey === 'EAU' || columnKey === 'Receipts') {
          // If the client sends `true`, save as string "TRUE" for Sheet checkbox behavior.
          // Otherwise, save as "" (empty string) for unchecked state.
          finalValue = (newValue === true || String(newValue).toLowerCase() === 'true') ?
          "TRUE" : "";
      }
      
      rangeToUpdate.setValue(finalValue);
      Logger.log(`✅ Updated UniqueID ${uniqueID}: ${columnKey} set to ${finalValue}`);
      return true;
    }
  }
  
  throw new Error(`❌ UniqueID ${uniqueID} not found in Payments sheet.`);
}


function loadGeneralComment(date) {
  const SPREADSHEET_ID = "1Z5AYTJe6GH0V5zF2-l0E48Oy9dwDezuVv-KTPc8GdH8";
  const SHEET_NAME = "ExpenseDetails";
  const sheet = SpreadsheetApp.openById(SPREADSHEET_ID).getSheetByName(SHEET_NAME);
  
  if (!sheet) return "";
  const targetDate = date.trim();
  
  // Get all data from Columns I and J (Date and Comment)
  const range = sheet.getRange("I:J");
  const values = range.getValues();
  
  for (let i = 1; i < values.length; i++) { // Start from row 2 (index 1)
    const rawDate = values[i][0]; // Column I (Date)
    const comment = values[i][1]; // Column J (Comment)
    
    if (!rawDate) continue; 
    
    let cellDate = "";
    if (rawDate instanceof Date) {
      cellDate = Utilities.formatDate(rawDate, Session.getScriptTimeZone(), "yyyy-MM-dd");
    } else if (typeof rawDate === 'string') {
      cellDate = rawDate.trim();
    }
    
    if (cellDate === targetDate) {
      return String(comment || "").trim();
    }
  }

  return ""; 
}

/**
 * Saves or updates a general comment for a specific date in columns I:K.
 * Searches for an existing record by date (Column I) to ensure only one entry per date.
 */
function saveGeneralComment(payload) {
  const SPREADSHEET_ID = "1Z5AYTJe6GH0V5zF2-l0E48Oy9dwDezuVv-KTPc8GdH8";
  const SHEET_NAME = "ExpenseDetails";
  const sheet = SpreadsheetApp.openById(SPREADSHEET_ID).getSheetByName(SHEET_NAME);
  if (!sheet) {
    throw new Error("Sheet 'ExpenseDetails' not found.");
  }

  const { date, comments } = payload;
  const targetDate = date.trim();
  // 1. Search for existing record by Date (Column I)
  const dateColumn = sheet.getRange("I:I").getValues();
  let foundRow = -1;
  let existingUniqueID = null;

  for (let i = 1; i < dateColumn.length; i++) { 
    const rawDate = dateColumn[i][0];
    if (!rawDate) continue; 
    
    let cellDate = "";
    if (rawDate instanceof Date) {
      cellDate = Utilities.formatDate(rawDate, Session.getScriptTimeZone(), "yyyy-MM-dd");
    } else if (typeof rawDate === 'string') {
      cellDate = rawDate.trim();
    }
    
    if (cellDate === targetDate) {
      foundRow = i + 1; // Get existing UniqueID from Column K (11th column)
      existingUniqueID = sheet.getRange(foundRow, 11).getValue(); 
      break;
    }
  }

  // 2. Prepare the data row (Columns I, J, K)
  const uniqueID = existingUniqueID || Utilities.getUuid();
  const rowValues = [
    targetDate, // Date (I)
    comments,   // General Comments (J)
    uniqueID    // UniqueID (K)
  ];
  // 3. Handle INSERT or UPDATE
  if (foundRow !== -1) {
    // UPDATE: Overwrite Columns I, J, K in the found row
    sheet.getRange(foundRow, 9, 1, 3).setValues([rowValues]); // 9 is Column I
  } else {
    // INSERT: Find the next available row (using the first empty cell in Column I logic)
    let rowToInsert = sheet.getLastRow() + 1;
    for (let i = 1; i < dateColumn.length; i++) {
        if (!dateColumn[i][0]) {
            rowToInsert = i + 1;
            break;
        }
    }
    
    sheet.getRange(rowToInsert, 9, 1, 3).setValues([rowValues]); // 9 is Column I
  }

  return { uniqueID: uniqueID };
}

/**
 * Saves or updates the Reported Amount for a specific date in columns M:P.
 * The columns are: M:Date, N:ReportedAmount, O:EntryAfterAuditUniqueID, P:Timestamp
 */
function saveReportedAmount(payload) {
  const { date, reportedAmount } = payload;
  const ss = SpreadsheetApp.openById("1Z5AYTJe6GH0V5zF2-l0E48Oy9dwDezuVv-KTPc8GdH8");
  const sheet = ss.getSheetByName("ExpenseDetails");
  if (!sheet) throw new Error("Sheet not found: ExpenseDetails");

  const targetDate = date.trim();
  // Ensure we save a number or an empty string, as provided by the client
  const amountToSave = reportedAmount === "" ? "" : parseFloat(reportedAmount); 
  const currentTimestamp = new Date();

  // Search in the Date column (M - index 13)
  const dateColumn = sheet.getRange("M:M").getValues();
  let foundRow = -1;
  let existingUniqueID = Utilities.getUuid(); // Default to new ID
  
  for (let i = 1; i < dateColumn.length; i++) { 
    const rawDate = dateColumn[i][0];
    if (!rawDate) continue;

    let cellDate = "";
    if (rawDate instanceof Date) {
      cellDate = Utilities.formatDate(rawDate, Session.getScriptTimeZone(), "yyyy-MM-dd");
    } else if (typeof rawDate === 'string') {
      cellDate = rawDate.trim();
    }

    if (cellDate === targetDate) {
      foundRow = i + 1; // 1-based row number
      // Retrieve the existing UniqueID from Column O (15)
      existingUniqueID = sheet.getRange(foundRow, 15).getValue() || existingUniqueID;
      break;
    }
  }
  
  // Columns M=13, N=14, O=15, P=16 (4 columns total for M:P)
  const rowValues = [
    targetDate,         // M: Date
    amountToSave,       // N: ReportedAmount
    existingUniqueID,   // O: EntryAfterAuditUniqueID
    currentTimestamp    // P: Timestamp
  ];
  if (foundRow !== -1) {
    // UPDATE: Overwrite M, N, O, P in the found row
    sheet.getRange(foundRow, 13, 1, 4).setValues([rowValues]);
    Logger.log(`Updated Reported Amount for ${targetDate} at row ${foundRow}.`);

  } else {
    // INSERT: Find the next available row 
    let rowToInsert = sheet.getLastRow() + 1;
    for (let i = 1; i < dateColumn.length; i++) {
        if (!dateColumn[i][0]) {
            rowToInsert = i + 1;
            break;
        }
    }
    
    // Set Date in M (13), Amount in N (14), UniqueID in O (15), Timestamp in P (16)
    sheet.getRange(rowToInsert, 13, 1, 4).setValues([rowValues]);
    Logger.log(`Inserted new Reported Amount row at ${rowToInsert}.`);
  }
}

/**
 * Loads the Reported Amount for a specific date from column N.
 */
function loadReportedAmount(date) {
  const ss = SpreadsheetApp.openById("1Z5AYTJe6GH0V5zF2-l0E48Oy9dwDezuVv-KTPc8GdH8");
  const sheet = ss.getSheetByName("ExpenseDetails");
  if (!sheet) return "";
  
  const targetDate = date.trim();
  const lastRow = sheet.getLastRow();
  // Retrieve M:P (Date, Reported Amount, UniqueID, Timestamp - 4 columns)
  const data = sheet.getRange(2, 13, lastRow - 1, 4).getValues();
  const timeZone = Session.getScriptTimeZone();

  for (let i = 0; i < data.length; i++) {
    const rowDate = data[i][0]; // Column M (Date)
    const reportedAmount = data[i][1]; // Column N (Reported Amount)
    const uniqueID = data[i][2]; // Column O (UniqueID)
    const timestamp = data[i][3]; // Column P (Timestamp)

    if (!rowDate) continue;

    let cellDate = "";
    if (rowDate instanceof Date) {
      cellDate = Utilities.formatDate(rowDate, timeZone, "yyyy-MM-dd");
    } else if (typeof rowDate === 'string') {
      cellDate = rowDate.trim();
    }
    
    if (cellDate === targetDate) {
      // Format timestamp to a readable string for the client-side
      const formattedTimestamp = timestamp instanceof Date 
        ? Utilities.formatDate(timestamp, timeZone, "MM/dd/yyyy HH:mm:ss") 
        : String(timestamp || "");
      // Return an object containing all relevant data
      return { 
        reportedAmount: reportedAmount || "",
        uniqueID: uniqueID || "",
        timestamp: formattedTimestamp
      };
    }
  }
  
  // Return an empty object if no record is found
  return { reportedAmount: "", uniqueID: "", timestamp: "" };
}

/**
 * Writes the target date to the filter cell (Q3) in the Freebie sheet 
 * and reads the filtered results from the calculation range (S:X).
 *
 * @param {string} date - The date in "yyyy-MM-dd" format.
 * @returns {Array<Array<any>>} - Array of rows from the range S:X.
 */
function getPaidJORecords(date) {
  // Sheet ID for "Freebie"
  const SPREADSHEET_ID = "1lgYM5Vi5Atkn2mB28ONnvWVXzNNBTOkCrD2OeSec-bA"; 
  const SHEET_NAME = "Freebie";
  const ss = SpreadsheetApp.openById(SPREADSHEET_ID);
  const sheet = ss.getSheetByName(SHEET_NAME);

  if (!sheet) {
    Logger.log(`Sheet '${SHEET_NAME}' not found.`);
    return [];
  }

  const targetDate = date.trim();

  // 1. Write the target date to Q3 to trigger the filter formula
  // Note: App Script is 1-indexed for rows/columns.
  sheet.getRange("Q3").setValue(targetDate);
  Logger.log(`Wrote target date ${targetDate} to Q3 to trigger filter.`);
  // CRITICAL: We need to flush the changes before reading the results
  SpreadsheetApp.flush();
  // 2. Read the results from the target range S3:X (6 columns wide)
  // Get the range starting from row 3 (to skip the headers)
  const rangeToRead = sheet.getRange("S4:Y");
  const values = rangeToRead.getValues();

  // 3. Filter out empty rows at the end of the range
  const filteredRecords = values.filter(row => 
    String(row[1]).trim() !== "" // Filter: Ensure JO# (column T, which is index 1 of the S:X array) is present
  );
  // 4. Format any Date objects for client-side display (Column S is Date Created - index 0)
  const timeZone = Session.getScriptTimeZone();
  const formattedRecords = filteredRecords.map(row => {
      // Format Date Created (index 0)
      if (row[0] instanceof Date) {
          row[0] = Utilities.formatDate(row[0], timeZone, "MM/dd/yyyy");
      }
      // Format Date Paid (Column X is index 5)
      if (row[5] instanceof Date) {
          row[5] = Utilities.formatDate(row[5], timeZone, "MM/dd/yyyy HH:mm:ss");
      }
      return row;
  
  });

  Logger.log(`Retrieved ${formattedRecords.length} paid JO records.`);
  return formattedRecords;
}

/**
 * Writes the target date to cell R1 in the Delivery sheet 
 * and reads the filtered results from the range S2:W.
 *
 * @param {string} date - The date in "yyyy-MM-dd" format.
 * @returns {Array<Array<any>>} - Array of rows from the range S:W.
 */
function getGcashDeliveryRecords(date) {
  // Target Sheet ID: 1j6_dUObTmC479ol5FNQ-JjozhBVbQXM6ZMM5Vf96MO8
  const SPREADSHEET_ID = "1j6_dUObTmC479ol5FNQ-JjozhBVbQXM6ZMM5Vf96MO8"; 
  const SHEET_NAME = "PaymentsSheet";
  const ss = SpreadsheetApp.openById(SPREADSHEET_ID);
  const sheet = ss.getSheetByName(SHEET_NAME);

  if (!sheet) {
    Logger.log(`Sheet '${SHEET_NAME}' not found in Delivery sheet ID.`);
    return [];
  }

  const targetDate = date.trim();

  // 1. Write the target date to cell R1 to trigger the sheet formula
  // (Assuming R1 is the input cell since data starts at S2)
  sheet.getRange("R1").setValue(targetDate);
  
  // CRITICAL: Flush changes so the formula in the sheet updates before we read
  SpreadsheetApp.flush();

  // 2. Read the results from the range S2:Y (Columns 19 to 25)
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return [];

  // FIX: Start reading at column 19 (S) and read 7 columns (S-Y) 
  const range = sheet.getRange(2, 19, lastRow - 1, 7); 
  const values = range.getValues();
  
  // The resulting array columns are now: 
  // [0: Date Delivered (S), 1: JO (T), 2: Staff (U), 3: Type (V), 4: Customer Name (W), 5: Gcash Ref# (X), 6: Gcash Pic (Y)]


  // 3. Filter out empty rows (Check if the first cell in the row is empty)
  const filtered = values.filter(row => String(row[0]).trim() !== "");

  // 4. Format Date objects to strings for the client
  const timeZone = Session.getScriptTimeZone();
  const formatted = filtered.map(row => {
    return row.map((cell, index) => {
      // The Date Delivered column (index 0) is a Date object (Timestamp)
      if (index === 0 && cell instanceof Date) {
        // Use the full timestamp format for the client
        return Utilities.formatDate(cell, timeZone, "MM/dd/yyyy HH:mm:ss"); 
      }
      if (cell instanceof Date) {
        // Fallback for any other Date object (though likely none if S is the only Date column)
        return Utilities.formatDate(cell, timeZone, "MM/dd/yyyy HH:mm:ss");
      }
      return String(cell || "");
    });
  });

  Logger.log(`✅ Retrieved ${formatted.length} GCash Delivery rows from S2:Y for ${date}`);
  return formatted.reverse(); 
}


/**
 * Retrieves and filters "Pay for New Load" records (R:Y) from the Payments sheet 
 * based on a specific date (Column S).
 *
 * @param {string} selectedDate - The date in "yyyy-MM-dd" format.
 * @returns {Array<Array<any>>} - An array of New Load payment records, reverse-ordered.
 */
function getNewLoadPaymentsByDate(selectedDate) {
  const ss = SpreadsheetApp.openById("1Z5AYTJe6GH0V5zF2-l0E48Oy9dwDezuVv-KTPc8GdH8");
  const sheet = ss.getSheetByName("Payments");

  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return [];

  const target = selectedDate.trim();
  // Retrieve 8 columns: R to Y (Column 18 to 25)
  const data = sheet.getRange(2, 18, lastRow - 1, 8).getValues();

  // Filter the data based on column S date (Index 1 of the R:Y array)
  const filtered = data.filter(row => {
    const raw = row[1]; // column S (Date)
    if (!raw) return false;

    let cellDate = "";
    if (raw instanceof Date) {
      cellDate = Utilities.formatDate(raw, Session.getScriptTimeZone(), "yyyy-MM-dd");
    } else if (typeof raw === 'string') {
      cellDate = raw.trim();
    }
    return cellDate === target;
  });

  // Format Date objects in the filtered rows to strings
  const formatted = filtered.map(row => {
    const timeZone = Session.getScriptTimeZone();
    
    // Column 0: Timestamp (R)
    const col0 = row[0] instanceof Date 
                  ? Utilities.formatDate(row[0], timeZone, "MM/dd/yyyy HH:mm") 
                  : String(row[0] || "");
   
    // Column 1: Date (S)
    const col1 = row[1] instanceof Date 
                  ? Utilities.formatDate(row[1], timeZone, "yyyy-MM-dd") 
                  : String(row[1] || "");
                  
    // Columns 2-7 are JO#, Customer Name, Amount, Comments, UniqueID, PayforNewLoad
    // The rest of the columns are assumed to be simple strings/numbers
    return [col0, col1, String(row[2] || ""), String(row[3] || ""), row[4], String(row[5] || ""), String(row[6] || ""), String(row[7] || "")];
  });
  
  Logger.log(`✅ Found and FORMATTED ${formatted.length} New Load rows for ${selectedDate}`);
  return formatted.reverse(); // Display most recent first
}


/**
 * Checks whether a JO# has already been submitted in the Payments sheet.
 * Looks in both the Standard range (Column D) and the New Load range (Column T).
 * Returns { isDuplicate: false } if clean, or { isDuplicate: true, dateUsed: "MMM dd, yyyy" } if found.
 */
function checkJODuplicate(joNumber) {
  if (!joNumber || String(joNumber).trim() === "") return { isDuplicate: false };

  const ss = SpreadsheetApp.openById("1Z5AYTJe6GH0V5zF2-l0E48Oy9dwDezuVv-KTPc8GdH8");
  const sheet = ss.getSheetByName("Payments");
  const lastRow = sheet.getLastRow();

  if (lastRow < 2) return { isDuplicate: false };

  const joToCheck = String(joNumber).trim().toLowerCase();

  // Fetch columns A through T (1 to 20) to cover both standard (D=col4) and new load (T=col20)
  const data = sheet.getRange(2, 1, lastRow - 1, 20).getValues();

  for (let i = 0; i < data.length; i++) {
    const row = data[i];

    // Standard payments: JO# is in Column D (index 3), date in Column B (index 1)
    const standardJO   = String(row[3]).trim().toLowerCase();
    const standardDate = row[1]; // Column B: Date

    // New Load payments: JO# is in Column T (index 19), date in Column S (index 18)
    const newLoadJO   = String(row[19]).trim().toLowerCase();
    const newLoadDate = row[18]; // Column S: Date

    if (standardJO === joToCheck) {
      return { isDuplicate: true, dateUsed: formatSafeDate(standardDate) };
    }

    if (newLoadJO === joToCheck) {
      return { isDuplicate: true, dateUsed: formatSafeDate(newLoadDate) };
    }
  }

  return { isDuplicate: false };
}

/**
 * Helper: formats a Date object or string into a readable "MMM dd, yyyy" string.
 */
function formatSafeDate(val) {
  if (!val) return "an unknown date";
  if (val instanceof Date) return Utilities.formatDate(val, "GMT+8", "MMM dd, yyyy");
  return String(val);
}

/**
 * Fetches unreported JO records from the "Unreported" sheet where Col F = 0.
 * Returns only Cols A, B, C, D and only rows within the last 6 months.
 * Groups results by "MMMM yyyy" month label, sorted newest month first.
 *
 * @returns {Object} - { "June 2025": [[A,B,C,D], ...], "May 2025": [...], ... }
 */
/**
 * Fetches unreported JO records from the "Unreported" sheet where Col G (Reported) = 0 or blank.
 * Returns Cols A, B, C, D plus F, I, J, K, L, only for rows within the last 6 months.
 * Groups results by "MMMM yyyy" month label.
 *
 * Each row: [A Date, B JOR#, C Customer, D Amount, F DatePaid, I In Payments Portal, J Delivered, K Pay Dur Delivery, L 6DigitGcash]
 *
 * @returns {Object} - { "September 2026": [[...], ...], "August 2026": [...], ... }
 */
function getUnreportedByMonth() {
  const ss = SpreadsheetApp.openById("1PHoO3BshSXkv7ExXPiT3DfpTLADzCbSp3Aa0qkZT8W0");
  const sheet = ss.getSheetByName("Unreported");
  const timeZone = "GMT+8";

  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return {};

  // Fetch A:L (12 columns): G is used to filter, A-D and F,I,J,K,L are returned
  const dataRange = sheet.getRange(2, 1, lastRow - 1, 12);
  const data = dataRange.getValues();
  const display = dataRange.getDisplayValues(); // text exactly as shown in the sheet

  // Cutoff: first day of the month, 6 months ago
  const now = new Date();
  const sixMonthsAgo = new Date(now.getFullYear(), now.getMonth() - 6, 1);

  const grouped = {};

  data.forEach(function(row, i) {
    const d = display[i];
    const rawDate = row[0]; // Col A: Date
    const colG    = row[6]; // Col G: Reported (0 or blank = unreported)

    // Must have a valid date in Col A
    if (!rawDate || !(rawDate instanceof Date)) return;

    // Include only if Col G is 0, blank, false, or null
    const gStr = String(colG).trim();
    const gNum = parseFloat(gStr);
    const isUnreported = (colG === 0) || (colG === "") || (colG === false) || (colG === null) || (gStr === "") || (!isNaN(gNum) && gNum === 0);
    if (!isUnreported) return;

    // Only include rows within the last 6 months
    if (rawDate < sixMonthsAgo) return;

    const monthLabel = Utilities.formatDate(rawDate, timeZone, "MMMM yyyy");
    const dateStr    = Utilities.formatDate(rawDate, timeZone, "MM/dd/yyyy");

    const colB = String(row[1] || "").trim(); // JOR#
    const colC = String(row[2] || "").trim(); // Customer
    const colD = row[3];                      // Amount (keep as number)

    if (!grouped[monthLabel]) grouped[monthLabel] = [];
    grouped[monthLabel].push([
      dateStr, colB, colC, colD,  // 0-3: A, B, C, D
      d[5],                       // 4: F  DATEPAID
      d[8],                       // 5: I  In Payments Portal
      d[9],                       // 6: J  Delivered
      d[10],                      // 7: K  Pay Dur Delivery
      d[11]                       // 8: L  6DigitGcash
    ]);
  });

  // Sort rows within each month by date descending
  Object.keys(grouped).forEach(function(month) {
    grouped[month].sort(function(a, b) {
      return new Date(b[0]) - new Date(a[0]);
    });
  });

  return grouped;
}

function checkLogin(inputUser, inputPass) {
  // Define your credentials here
  const adminUser = "admin";
  const adminPass = "Welcome23181212!";

  if (inputUser === adminUser && inputPass === adminPass) {
    return true;
  }
  return false;
}


// ============================================================
// ADMIN EDIT UNLOCK (shared, time-limited)
// The portal locks entries older than 48 hours. An admin can unlock ONE OR MORE dates for everyone for a limited
// time: a single day, several picked days, or a whole week (Monday to Sunday). Every unlock / re-lock is logged in the
// "EditUnlocks" sheet (Payments spreadsheet): Date | UnlockedAt | ExpiresAt | UnlockedBy | Note | RevokedAt | UniqueID
// A multi-date unlock writes one row per date, all with the same times and note.
// ============================================================

// 'yyyy-MM-dd' key from a cell value that may be a Date or a text
function dateKey_(v) {
  if (v instanceof Date) return Utilities.formatDate(v, Session.getScriptTimeZone(), "yyyy-MM-dd");
  return String(v == null ? "" : v).trim();
}

function emptyUnlockStatus_() {
  return { unlocked: false, expiresAt: 0, expiresLabel: "", by: "", note: "" };
}

// Status of many dates with ONE read of the log: { 'yyyy-MM-dd': { unlocked, expiresAt, expiresLabel, by, note } }
function editUnlockStatusMap_(keys) {
  const out = {};
  keys.forEach(function(k) { out[k] = emptyUnlockStatus_(); });
  const sheet = SpreadsheetApp.openById("1Z5AYTJe6GH0V5zF2-l0E48Oy9dwDezuVv-KTPc8GdH8")
    .getSheetByName("EditUnlocks");
  if (!sheet) return out;
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return out;

  const now = Date.now();
  sheet.getRange(2, 1, lastRow - 1, 6).getValues().forEach(function(r) {
    const o = out[dateKey_(r[0])];
    if (!o || r[5]) return;                                    // another date / re-locked by an admin
    const exp = r[2] instanceof Date ? r[2].getTime() : Date.parse(String(r[2]));
    if (!exp || exp <= now) return;                            // expired
    if (exp > o.expiresAt) {
      o.unlocked = true;
      o.expiresAt = exp;
      o.by = String(r[3] || "");
      o.note = String(r[4] || "");
    }
  });
  keys.forEach(function(k) {
    if (out[k].unlocked) out[k].expiresLabel = Utilities.formatDate(new Date(out[k].expiresAt), Session.getScriptTimeZone(), "MMM dd, h:mm a");
  });
  return out;
}

/**
 * Is this date currently unlocked by an admin?
 * @returns {{unlocked: boolean, expiresAt: number, expiresLabel: string, by: string, note: string}}
 */
function getEditUnlockStatus(dateString) {
  const target = String(dateString || "").trim();
  if (!target) return emptyUnlockStatus_();
  return editUnlockStatusMap_([target])[target];
}

// Keeps only real 'yyyy-MM-dd' calendar dates, without duplicates, sorted
function cleanDateList_(list) {
  const seen = {};
  const out = [];
  (list || []).forEach(function(d) {
    const s = String(d == null ? "" : d).trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || seen[s]) return;
    const t = new Date(s + "T00:00:00Z");
    if (isNaN(t.getTime()) || t.toISOString().slice(0, 10) !== s) return;      // e.g. 2026-02-31
    seen[s] = true;
    out.push(s);
  });
  return out.sort();
}

/**
 * Admin only (re-checks the admin login): unlock several dates for everyone for `hours` hours (default 24, max 168).
 * @param {string[]} dateList  'yyyy-MM-dd' dates (max 62)
 * @returns {{dates: string[], statuses: Object}}  statuses[date] = { unlocked, expiresAt, expiresLabel, by, note }
 */
function adminUnlockDates(user, pass, dateList, hours, note) {
  if (!checkLogin(user, pass)) throw new Error("Invalid admin credentials.");
  const dates = cleanDateList_(dateList);
  if (!dates.length) throw new Error("No valid dates selected.");
  if (dates.length > 62) throw new Error("Too many dates at once (max 62).");
  let h = parseFloat(hours);
  if (isNaN(h) || h <= 0) h = 24;
  h = Math.min(h, 168);

  const ss = SpreadsheetApp.openById("1Z5AYTJe6GH0V5zF2-l0E48Oy9dwDezuVv-KTPc8GdH8");
  let sheet = ss.getSheetByName("EditUnlocks");
  if (!sheet) {
    sheet = ss.insertSheet("EditUnlocks");
    sheet.appendRow(["Date", "UnlockedAt", "ExpiresAt", "UnlockedBy", "Note", "RevokedAt", "UniqueID"]);
    sheet.getRange("A1:G1").setFontWeight("bold");
    sheet.getRange("A:A").setNumberFormat("@");              // keep dates as text
  }

  let who = String(user);
  try {
    const email = Session.getActiveUser().getEmail();
    if (email) who += " (" + email + ")";
  } catch (e) { /* email not available for this deployment */ }

  const now = new Date();
  const expires = new Date(now.getTime() + h * 60 * 60 * 1000);
  const rows = dates.map(function(d) { return [d, now, expires, who, String(note || ""), "", Utilities.getUuid()]; });
  const start = sheet.getLastRow() + 1;
  sheet.getRange(start, 1, rows.length, 1).setNumberFormat("@");
  sheet.getRange(start, 1, rows.length, 7).setValues(rows);   // one write for all the dates
  SpreadsheetApp.flush();
  return { dates: dates, statuses: editUnlockStatusMap_(dates) };
}

/** Admin only: end the unlock of several dates right away. Returns { dates, statuses } like adminUnlockDates. */
function adminRelockDates(user, pass, dateList) {
  if (!checkLogin(user, pass)) throw new Error("Invalid admin credentials.");
  const dates = cleanDateList_(dateList);
  if (!dates.length) throw new Error("No valid dates selected.");
  if (dates.length > 62) throw new Error("Too many dates at once (max 62).");
  const wanted = {};
  dates.forEach(function(d) { wanted[d] = true; });

  const sheet = SpreadsheetApp.openById("1Z5AYTJe6GH0V5zF2-l0E48Oy9dwDezuVv-KTPc8GdH8")
    .getSheetByName("EditUnlocks");
  if (sheet) {
    const lastRow = sheet.getLastRow();
    if (lastRow >= 2) {
      const rows = sheet.getRange(2, 1, lastRow - 1, 6).getValues();
      const now = new Date();
      let changed = false;
      const revoked = rows.map(function(r) {
        if (wanted[dateKey_(r[0])] && !r[5]) { changed = true; return [now]; }
        return [r[5]];
      });
      if (changed) {
        sheet.getRange(2, 6, revoked.length, 1).setValues(revoked);   // one write for all the dates
        SpreadsheetApp.flush();
      }
    }
  }
  return { dates: dates, statuses: editUnlockStatusMap_(dates) };
}

/** One date (kept for older callers): unlock for `hours` hours. */
function adminUnlockDate(user, pass, dateString, hours, note) {
  const target = String(dateString || "").trim();
  return adminUnlockDates(user, pass, [target], hours, note).statuses[target];
}

/** One date (kept for older callers): end the unlock right away. */
function adminRelockDate(user, pass, dateString) {
  const target = String(dateString || "").trim();
  return adminRelockDates(user, pass, [target]).statuses[target];
}

/**
 * Fetches the admin comment for a specific date from the 'AdminNotes' sheet.
 * Uses Spreadsheet ID: 1Z5AYTJe6GH0V5zF2-l0E48Oy9dwDezuVv-KTPc8GdH8
 */
function getAdminNotesForDate(dateString) {
  const SS_ID = "1Z5AYTJe6GH0V5zF2-l0E48Oy9dwDezuVv-KTPc8GdH8";
  const ss = SpreadsheetApp.openById(SS_ID);
  const sheet = ss.getSheetByName("AdminNotes");
  
  if (!sheet) return ""; // Returns empty if the sheet hasn't been created yet

  const data = sheet.getDataRange().getValues();
  // Standardize the input date to your preferred MM-dd-yyyy format for comparison
  const targetDate = Utilities.formatDate(new Date(dateString), "GMT+8", "MM-dd-yyyy");

  for (let i = 1; i < data.length; i++) {
    let rowDate = "";
    if (data[i][0] instanceof Date) {
      rowDate = Utilities.formatDate(data[i][0], "GMT+8", "MM-dd-yyyy");
    } else {
      rowDate = String(data[i][0]).trim();
    }
    
    if (rowDate === targetDate) {
      return data[i][1]; // Column B: Admin Comments
    }
  }
  return "";
}

/**
 * Saves or updates an admin comment for a specific date in the 'AdminNotes' sheet.
 */
function saveAdminNotesForDate(dateString, notes) {
  const SS_ID = "1Z5AYTJe6GH0V5zF2-l0E48Oy9dwDezuVv-KTPc8GdH8";
  const ss = SpreadsheetApp.openById(SS_ID);
  let sheet = ss.getSheetByName("AdminNotes");
  
  // Create the sheet if it doesn't exist
  if (!sheet) {
    sheet = ss.insertSheet("AdminNotes");
    sheet.appendRow(["Date", "Admin Comments"]);
    sheet.getRange("A1:B1").setFontWeight("bold");
  }

  const targetDate = Utilities.formatDate(new Date(dateString), "GMT+8", "MM-dd-yyyy");
  const data = sheet.getDataRange().getValues();
  let foundRow = -1;

  // Check if a record for this date already exists to prevent duplicates
  for (let i = 1; i < data.length; i++) {
    let rowDate = (data[i][0] instanceof Date) 
      ? Utilities.formatDate(data[i][0], "GMT+8", "MM-dd-yyyy") 
      : String(data[i][0]).trim();
      
    if (rowDate === targetDate) {
      foundRow = i + 1;
      break;
    }
  }

  if (foundRow !== -1) {
    // Update the existing comment in Column B
    sheet.getRange(foundRow, 2).setValue(notes);
  } else {
    // Add a new row with the date and comment
    sheet.appendRow([targetDate, notes]);
  }
  return true;
}

/**
 * Fetches data from columns B3:M of spreadsheet ID 1L3bJSEtCe194qrxghb4cJuwHYBzMuWTU2zJWeQYSns8, sheet name 'NO GCASH'.
 * Row 3 is treated as headers, and row 4 onwards as data rows.
 */
function getNoGcashRecords() {
  const SPREADSHEET_ID = "1L3bJSEtCe194qrxghb4cJuwHYBzMuWTU2zJWeQYSns8";
  const SHEET_NAME = "NO GCASH";
  
  const ss = SpreadsheetApp.openById(SPREADSHEET_ID);
  const sheet = ss.getSheetByName(SHEET_NAME);
  
  if (!sheet) {
    Logger.log(`Sheet '${SHEET_NAME}' not found.`);
    return { headers: [], rows: [] };
  }

  const lastRow = sheet.getLastRow();
  if (lastRow < 3) return { headers: [], rows: [] };

  // Row 3 is headers (Columns B to M -> Column 2 to 13, length 12)
  const headersRange = sheet.getRange(3, 2, 1, 12);
  const headers = headersRange.getValues()[0].map(String);

  if (lastRow < 4) return { headers: headers, rows: [] };

  // Data starts from row 4 to lastRow, columns 2 to 13 (12 columns)
  const dataRange = sheet.getRange(4, 2, lastRow - 3, 12);
  const values = dataRange.getValues();

  const timeZone = Session.getScriptTimeZone();
  const formattedRows = values
    .filter(row => row.some(cell => String(cell).trim() !== "")) // Filter out completely empty rows
    .map(row => {
      return row.map(cell => {
        if (cell instanceof Date) {
          return Utilities.formatDate(cell, timeZone, "MM/dd/yyyy");
        }
        return String(cell || "");
      });
    });

  Logger.log(`✅ Retrieved ${formattedRows.length} rows from 'NO GCASH' (B3:M).`);
  return { headers: headers, rows: formattedRows };
}
// Assign a JO# to an existing Payments row that has a blank JO#
function assignJOToPayment(payload) {
  const { uniqueID, joNumber } = payload;
  if (!uniqueID || !joNumber) throw new Error("Missing UniqueID or JO#.");

  const dup = checkJODuplicate(joNumber);
  if (dup.isDuplicate) {
    throw new Error("JO# " + joNumber + " was already saved on " + dup.dateUsed + ".");
  }

  const ss = SpreadsheetApp.openById("1Z5AYTJe6GH0V5zF2-l0E48Oy9dwDezuVv-KTPc8GdH8");
  const sheet = ss.getSheetByName("Payments");
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) throw new Error("No payments found.");

  // Standard range A:H -> D = JO# (col 4), H = UniqueID (index 7)
  const data = sheet.getRange(2, 1, lastRow - 1, 8).getValues();
  for (let i = 0; i < data.length; i++) {
if (String(data[i][7]).trim() === String(uniqueID).trim()) {
      sheet.getRange(i + 2, 4).setValue(joNumber);
      return true;
    }
  }
  throw new Error("Payment record not found.");
}

// ============================================================
// JO NOTES - a conversation thread per JO (Unreported tab > "No Gcash Screenshot Upload" table)
// Stored in the "JONotes" sheet of the Payments spreadsheet:
//   A JO# | B Note | C Author | D Timestamp | E UniqueID | F EditedAt | G EditedBy | H DeletedAt | I DeletedBy | J EditHistory | K Purpose
//
// PURPOSE (col K) keeps the lists apart: a note is tagged "No Gcash JO" (No Gcash Screenshot Upload table) or
// "Unreported JO" (Unreported Jobs list). The same JO# can have a separate thread in each. Notes saved before the
// Purpose column existed (blank) belong to "No Gcash JO", the only list that had notes at that time.
//
// WHO WROTE IT comes from the signed-in Google account (Session.getActiveUser), never from the browser:
//   - Author (col C) is the account's email, so nobody can post under someone else's name.
//   - Only the author can edit or delete a note (checked here on the server). Other users can read and reply.
//   - An edit keeps the previous text in EditHistory; a delete only stamps DeletedAt/DeletedBy (the row stays).
// If the account cannot be identified, the note is saved as "unknown" and nobody can change it from the portal.
// ============================================================

// '#30009' style key (trimmed, upper-case, always starts with '#')
function joKey_(v) {
  const s = String(v == null ? "" : v).trim().toUpperCase();
  return s && s.charAt(0) !== "#" ? "#" + s : s;
}

function joNotesHeaders_() {
  return ["JO#", "Note", "Author", "Timestamp", "UniqueID", "EditedAt", "EditedBy", "DeletedAt", "DeletedBy", "EditHistory", "Purpose"];
}

// The lists that have their own notes
function joPurposes_() { return ["No Gcash JO", "Unreported JO"]; }

// Purpose of a sheet row (blank = written before the Purpose column existed = No Gcash JO)
function joRowPurpose_(r) {
  const p = String(r[10] == null ? "" : r[10]).trim();
  return p || "No Gcash JO";
}

function joCheckPurpose_(p) {
  const s = String(p == null ? "" : p).trim();
  if (joPurposes_().indexOf(s) === -1) throw new Error("Unknown notes purpose: '" + s + "'.");
  return s;
}

// Email of the signed-in user (lower case), or "" when Google does not reveal it
function joViewerEmail_() {
  try { return String(Session.getActiveUser().getEmail() || "").trim().toLowerCase(); } catch (e) { return ""; }
}

// 'willmarbrin@gmail.com' -> 'willmarbrin'
function joDisplayName_(a) {
  const s = String(a == null ? "" : a).trim();
  if (!s) return "unknown";
  const at = s.indexOf("@");
  return at > 0 ? s.slice(0, at) : s;
}

// Returns the sheet; with createIfMissing it also creates it / adds the newer columns to an older 5-column sheet
function getJoNotesSheet_(createIfMissing) {
  const ss = SpreadsheetApp.openById("1Z5AYTJe6GH0V5zF2-l0E48Oy9dwDezuVv-KTPc8GdH8");
  let sheet = ss.getSheetByName("JONotes");
  const hdr = joNotesHeaders_();
  if (!sheet && createIfMissing) {
    sheet = ss.insertSheet("JONotes");
    sheet.appendRow(hdr);
    sheet.getRange("A1:K1").setFontWeight("bold");
    sheet.getRange("A:A").setNumberFormat("@");              // keep JO numbers as text
  } else if (sheet && createIfMissing) {
    const have = sheet.getLastColumn();
    if (have < hdr.length) {                                 // older sheet: add the newer columns (EditedAt..., Purpose)
      sheet.getRange(1, have + 1, 1, hdr.length - have).setValues([hdr.slice(have)]).setFontWeight("bold");
    }
  }
  return sheet;
}

// All data rows padded to 11 columns, each with its sheet row number
function readNoteRows_(sheet) {
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return [];
  const width = Math.min(11, sheet.getLastColumn());
  return sheet.getRange(2, 1, lastRow - 1, width).getValues().map(function(r, idx) {
    const row = r.slice();
    while (row.length < 11) row.push("");
    row.rowNum = idx + 2;
    return row;
  });
}

function joFmt_(d) {
  return d instanceof Date ? Utilities.formatDate(d, Session.getScriptTimeZone(), "MMM dd, yyyy h:mm a") : String(d == null ? "" : d);
}

// Live (not deleted) notes of one JO in one list (purpose), OLDEST FIRST (reads like a conversation). `mine` = written by the viewer.
function liveNotesFor_(rows, key, me, purpose) {
  return rows.filter(function(r) { return joKey_(r[0]) === key && !r[7] && joRowPurpose_(r) === purpose; })
    .map(function(r) {
      const authorFull = String(r[2] == null ? "" : r[2]).trim();
      return {
        note: String(r[1] == null ? "" : r[1]),
        author: joDisplayName_(authorFull),
        authorFull: authorFull,
        mine: !!me && authorFull.toLowerCase() === me,
        ts: joFmt_(r[3]),
        sortTs: r[3] instanceof Date ? r[3].getTime() : 0,
        rowNum: r.rowNum,
        uniqueID: String(r[4] == null ? "" : r[4]),
        edited: !!r[5],
        editedLabel: r[5] ? "Edited " + joFmt_(r[5]) : ""
      };
    })
    .sort(function(a, b) { return (a.sortTs - b.sortTs) || (a.rowNum - b.rowNum); })
    .map(function(n) { delete n.sortTs; delete n.rowNum; return n; });
}

// { notes: [...oldest first], viewer: { email, name, identified } }
function joThread_(key, purpose) {
  const me = joViewerEmail_();
  const sheet = getJoNotesSheet_(false);
  return {
    notes: sheet ? liveNotesFor_(readNoteRows_(sheet), key, me, purpose) : [],
    viewer: { email: me, name: me ? joDisplayName_(me) : "", identified: !!me }
  };
}

/** The thread of one JO in one list. getJONotes(jo, "No Gcash JO" | "Unreported JO") -> { notes: [...oldest first], viewer } */
function getJONotes(jo, purpose) {
  const p = joCheckPurpose_(purpose);
  const key = joKey_(jo);
  if (!key) return { notes: [], viewer: { email: joViewerEmail_(), name: "", identified: !!joViewerEmail_() } };
  return joThread_(key, p);
}

/**
 * Per list, per JO: how many notes and the latest one (note badge + "Latest Note" column):
 * { "No Gcash JO": { "#30009": { count, latest, author, ts } }, "Unreported JO": { ... } }
 */
function getJONoteSummary() {
  const out = {};
  joPurposes_().forEach(function(p) { out[p] = {}; });
  const sheet = getJoNotesSheet_(false);
  if (!sheet) return out;
  const best = {};
  readNoteRows_(sheet).forEach(function(r) {
    const k = joKey_(r[0]);
    if (!k || r[7]) return;                                   // skip blank / deleted
    const purpose = joRowPurpose_(r);
    if (!out[purpose]) return;                                // unknown tag typed by hand in the sheet
    const ts = r[3] instanceof Date ? r[3].getTime() : 0;
    const bk = purpose + "|" + k;
    const info = out[purpose][k] || (out[purpose][k] = { count: 0, latest: "", author: "", ts: "" });
    info.count++;
    if (best[bk] === undefined || ts >= best[bk]) {
      best[bk] = ts;
      info.latest = String(r[1] == null ? "" : r[1]);
      info.author = joDisplayName_(r[2]);
      info.ts = joFmt_(r[3]);
    }
  });
  return out;
}

// Runs fn while holding the script lock (several staff may save at the same time)
function withNotesLock_(fn) {
  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try { return fn(); } finally { lock.releaseLock(); }
}

/** Adds a note to the JO's thread in one list, written by the signed-in user. payload = { jo, note, purpose } -> thread */
function saveJONote(payload) {
  const purpose = joCheckPurpose_(payload && payload.purpose);
  const key = joKey_(payload && payload.jo);
  const note = String((payload && payload.note) || "").trim();
  if (!key) throw new Error("Missing JO#.");
  if (!note) throw new Error("The note is empty.");
  if (note.length > 2000) throw new Error("The note is too long (max 2000 characters).");
  const me = joViewerEmail_();                                // the author is NEVER taken from the browser

  withNotesLock_(function() {
    const sheet = getJoNotesSheet_(true);
    sheet.appendRow([key, note, me || "unknown", new Date(), Utilities.getUuid(), "", "", "", "", "", purpose]);
    SpreadsheetApp.flush();
  });
  return joThread_(key, purpose);
}

// Finds a live note row by JO# + UniqueID (+ the list it belongs to)
function findNoteRow_(sheet, key, uniqueID, purpose) {
  const rows = readNoteRows_(sheet);
  for (let i = 0; i < rows.length; i++) {
    if (joKey_(rows[i][0]) === key && String(rows[i][4]) === String(uniqueID) && !rows[i][7] && joRowPurpose_(rows[i]) === purpose) return rows[i];
  }
  return null;
}

// Only the author may change a note
function joAssertOwner_(row, me) {
  if (!me) throw new Error("Your Google account could not be identified, so notes cannot be changed.");
  if (String(row[2] == null ? "" : row[2]).trim().toLowerCase() !== me) throw new Error("You can only change your own notes.");
}

/** Edits one of YOUR notes. payload = { jo, uniqueID, note, purpose }. The old text is kept in EditHistory. */
function editJONote(payload) {
  const purpose = joCheckPurpose_(payload && payload.purpose);
  const key = joKey_(payload && payload.jo);
  const uid = String((payload && payload.uniqueID) || "");
  const note = String((payload && payload.note) || "").trim();
  if (!key || !uid) throw new Error("Missing note details.");
  if (!note) throw new Error("The note is empty.");
  if (note.length > 2000) throw new Error("The note is too long (max 2000 characters).");
  const me = joViewerEmail_();

  withNotesLock_(function() {
    const sheet = getJoNotesSheet_(true);
    const row = findNoteRow_(sheet, key, uid, purpose);
    if (!row) throw new Error("That note no longer exists (it may have been deleted).");
    joAssertOwner_(row, me);
    if (String(row[1]) === note) return;                      // nothing changed
    const now = new Date();
    const entry = "[" + joFmt_(now) + "] " + String(row[1]);
    const history = row[9] ? String(row[9]) + "\n---\n" + entry : entry;
    sheet.getRange(row.rowNum, 2).setValue(note);
    sheet.getRange(row.rowNum, 6, 1, 2).setValues([[now, me]]);
    sheet.getRange(row.rowNum, 10).setValue(history);
    SpreadsheetApp.flush();
  });
  return joThread_(key, purpose);
}

/** Deletes one of YOUR notes (soft delete: the row stays in the sheet, marked deleted). payload = { jo, uniqueID, purpose } */
function deleteJONote(payload) {
  const purpose = joCheckPurpose_(payload && payload.purpose);
  const key = joKey_(payload && payload.jo);
  const uid = String((payload && payload.uniqueID) || "");
  if (!key || !uid) throw new Error("Missing note details.");
  const me = joViewerEmail_();

  withNotesLock_(function() {
    const sheet = getJoNotesSheet_(true);
    const row = findNoteRow_(sheet, key, uid, purpose);
    if (!row) return;                                         // already deleted
    joAssertOwner_(row, me);
    sheet.getRange(row.rowNum, 8, 1, 2).setValues([[new Date(), me]]);
    SpreadsheetApp.flush();
  });
  return joThread_(key, purpose);
}

// ============================================================
// AUDIT RECORDS ("Audit" tab of the portal - administrator only)
// The "Audit" sheet of the Lavarauditfile spreadsheet, for the selected date.
// Columns shown: JO#, Date Created, Name, Amnt, Date Paid, Pay Type, Gcash-6, Comments.
// - The sheet is found by NAME ("Audit"); the sheet id (gid 1391835252) is only a fallback.
// - Columns are found by their HEADER NAMES, so moving or hiding columns in that sheet does not break this.
// - The audit date (column "Audt Date") decides which rows belong to the selected date.
// - Amnt, Date Paid, Pay Type and Comments can be EDITED from the portal (editAuditRecord). Every change is ADDED to the
//   end of the "Audit Trail" cell of that same row in this sheet. Whatever is already in that cell stays; each new edit
//   (same JO or same column or not) is appended below it.
// - Only the administrator account may use any of this (checked here, not just in the page).
// ============================================================

function auditFileId_() { return "1sNFv4EZney928hLz8zSjY6i7buAPG4DOHP0l1VF2Mcs"; }   // Lavarauditfile
function auditAdminEmail_() { return "willmarbrin@gmail.com"; }

// Throws unless the signed-in user is the administrator; returns the admin's email (lower case)
function auditAssertAdmin_() {
  let me = "";
  try { me = String(Session.getActiveUser().getEmail() || "").trim().toLowerCase(); } catch (e) { me = ""; }
  if (me !== auditAdminEmail_()) throw new Error("The Audit tab is available to the administrator only.");
  return me;
}

function auditColumnSpec_() {
  return [
    { key: "jo",       label: "JO#",             re: /^(jor|jo\s*#?)$/i,                kind: "text" },
    { key: "created",  label: "Date Created",    re: /^date created/i,                  kind: "date" },
    { key: "name",     label: "Name",            re: /^name$/i,                         kind: "text" },
    { key: "amount",   label: "Amnt",            re: /^(amount|amnt)$/i,                kind: "amount" },
    { key: "paid",     label: "Date Paid",       re: /^date paid/i,                     kind: "date" },
    { key: "type",     label: "Pay Type",        re: /^pay type/i,                      kind: "text" },
    { key: "gcash6",   label: "Gcash-6",         re: /^gcash-?\s?6/i,                   kind: "text" },
    { key: "comments", label: "Comments",        re: /^comments$/i,                     kind: "text" }
  ];
}

// The columns the portal may change
function auditEditableKeys_() { return ["amount", "paid", "type", "comments"]; }

// 'yyyy-MM-dd' from a Date (read in the SPREADSHEET's time zone), '07/02/2025' (US), '7/2/25 8:00 AM' or an ISO text; "" when not a date
function auditDateKey_(v, tz) {
  if (v instanceof Date) return Utilities.formatDate(v, tz || Session.getScriptTimeZone(), "yyyy-MM-dd");
  const s = String(v == null ? "" : v).trim();
  let m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})/);
  if (m) {
    let y = parseInt(m[3], 10);
    if (y < 100) y += 2000;
    return y + "-" + ("0" + m[1]).slice(-2) + "-" + ("0" + m[2]).slice(-2);
  }
  m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  return m ? m[1] + "-" + m[2] + "-" + m[3] : "";
}

// 'yyyy-MM-dd' -> 'MM/dd/yyyy'
function auditUsDate_(key) {
  const p = String(key || "").split("-");
  return p.length === 3 ? p[1] + "/" + p[2] + "/" + p[0] : String(key || "");
}

// The tab named "Audit"; if it does not exist, the sheet with gid 1391835252
function auditResolveSheet_(ss) {
  const byName = ss.getSheetByName("Audit");
  if (byName) return byName;
  const sheets = ss.getSheets();
  for (let i = 0; i < sheets.length; i++) {
    if (sheets[i].getSheetId() === 1391835252) return sheets[i];
  }
  throw new Error("There is no sheet named 'Audit' in Lavarauditfile.");
}

// Header row (first of rows 1-4 that has a "Date Created" cell) and the columns we know, found by header name
function auditHeaderInfo_(sheet) {
  const lastRow = sheet.getLastRow();
  const lastCol = sheet.getLastColumn();
  const top = sheet.getRange(1, 1, Math.min(4, lastRow), lastCol).getValues();
  let hdrRow = 0, hdr = null;
  for (let r = 0; r < top.length && !hdr; r++) {
    if (top[r].some(function(c) { return /^date created/i.test(String(c).trim()); })) { hdrRow = r + 1; hdr = top[r]; }
  }
  if (!hdr) throw new Error("Could not find the header row (a 'Date Created' column) in the '" + sheet.getName() + "' sheet.");
  const cols = [];
  auditColumnSpec_().forEach(function(s) {
    const idx = hdr.findIndex(function(h) { return s.re.test(String(h).trim()); });
    if (idx !== -1) cols.push({ key: s.key, label: s.label, kind: s.kind, idx: idx });
  });
  return {
    hdrRow: hdrRow, hdr: hdr, cols: cols, lastCol: lastCol,
    auditIdx: hdr.findIndex(function(h) { return /^aud[i]?t date$/i.test(String(h).trim()); }),
    trailIdx: hdr.findIndex(function(h) { return /^audit trail$/i.test(String(h).trim()); })
  };
}

// A date cell as text: Date Paid keeps its time of day when it has one
function auditFmtDate_(v, tz, withTime) {
  if (!(v instanceof Date)) return String(v == null ? "" : v).trim();
  const hm = Utilities.formatDate(v, tz, "HH:mm");
  return Utilities.formatDate(v, tz, withTime && hm !== "00:00" ? "MM/dd/yyyy h:mm a" : "MM/dd/yyyy");
}

// What the portal shows for a cell
function auditDisplay_(col, v, tz) {
  if (col.kind === "date") return auditFmtDate_(v, tz, col.key === "paid");
  if (col.kind === "amount") {
    const n = typeof v === "number" ? v : parseFloat(String(v).replace(/[^0-9.\-]/g, ""));
    return isNaN(n) ? String(v == null ? "" : v).trim() : n;
  }
  return String(v == null ? "" : v).trim();
}

// Photos in a cell -> [{thumb, full}] (or [{text}] when the cell holds plain text). Only used for columns of kind "media".
function auditMediaItems_(value, formula) {
  let raw = "";
  const fm = String(formula || "").match(/IMAGE\(\s*"([^"]+)"/i);
  if (fm) raw = fm[1];
  else if (value && typeof value === "object" && !(value instanceof Date)) {
    try {
      raw = (typeof value.getContentUrl === "function" && value.getContentUrl()) ||
            (typeof value.getUrl === "function" && value.getUrl()) || "";
    } catch (e) { raw = ""; }
  } else raw = String(value == null ? "" : value).trim();
  if (!raw) return [];

  const items = [];
  raw.split(/[\s,;]+/).forEach(function(p) {
    if (!/^https?:\/\//i.test(p)) return;
    const m = p.match(/\/d\/([\w-]{15,})/) || p.match(/[?&]id=([\w-]{15,})/);
    if (m) items.push({ thumb: "https://drive.google.com/thumbnail?id=" + m[1] + "&sz=w400", full: "https://drive.google.com/file/d/" + m[1] + "/view" });
    else items.push({ thumb: p, full: p });
  });
  return items.length ? items : [{ text: raw.slice(0, 200) }];
}

// JO# as a match key: "#12702", "12702", " jo 12702 " -> "12702"
function auditJoKey_(v) {
  return String(v == null ? "" : v).trim().replace(/^(jor|jo)\s*/i, "").replace(/^#+\s*/, "").trim().toLowerCase();
}

/**
 * Adds 3 photo columns (Media, Media2, Media3) to the audit rows, taken from the "Delivery" tab of LavarSiteDb2_Pickup
 * (col A JOR = JO# without "#", cols F/G/H = media, media2, media3). When a JO has several Delivery rows, the photos
 * of all of them are shown (no duplicates). The Delivery tab's JOR -> photos map is cached for 5 minutes.
 */
function auditAttachDeliveryMedia_(result, force) {
  const joIdx = (result.columns || []).findIndex(function(c) { return c.key === "jo"; });
  const keys = ["dmedia1", "dmedia2", "dmedia3"], labels = ["Media", "Media2", "Media3"];
  keys.forEach(function(k, j) { result.columns.push({ key: k, label: labels[j], kind: "media" }); });
  let map = null;
  if (joIdx !== -1 && result.rows.length) {
    try { map = auditDeliveryMediaMap_(force); } catch (e) { Logger.log("Delivery media not loaded: " + e); result.mediaError = String(e && e.message || e); }
  }
  result.rows.forEach(function(r) {
    const hit = map && joIdx !== -1 ? map[auditJoKey_(r[joIdx])] : null;
    for (let j = 0; j < 3; j++) {
      const items = [];
      const seen = {};
      (hit ? hit[j] : []).forEach(function(raw) {
        auditMediaItems_(raw, "").forEach(function(it) {
          const id = it.full || it.text;
          if (!seen[id]) { seen[id] = true; items.push(it); }
        });
      });
      r.push(items);
    }
  });
}

// { "12702": [[media cells], [media2 cells], [media3 cells]] } from LavarSiteDb2_Pickup > Delivery (cached 5 min)
function auditDeliveryMediaMap_(force) {
  const ck = "audit_delmedia_v1";
  const hit = force ? null : cacheGetBig_(ck);
  if (hit) return hit;
  const sheet = SpreadsheetApp.openById("1j6_dUObTmC479ol5FNQ-JjozhBVbQXM6ZMM5Vf96MO8").getSheetByName("Delivery");
  if (!sheet) throw new Error("No 'Delivery' sheet in LavarSiteDb2_Pickup.");
  const last = sheet.getLastRow();
  const map = {};
  if (last >= 2) {
    const vals = sheet.getRange(2, 1, last - 1, 8).getValues();      // A..H
    vals.forEach(function(v) {
      const k = auditJoKey_(v[0]);
      if (!k) return;
      const m = [v[5], v[6], v[7]].map(function(x) { return String(x == null ? "" : x).trim(); });
      if (!m[0] && !m[1] && !m[2]) return;
      const e = map[k] || (map[k] = [[], [], []]);
      for (let j = 0; j < 3; j++) if (m[j]) e[j].push(m[j]);
    });
  }
  cachePutBig_(ck, map, 300);
  return map;
}

/**
 * Audit tab (administrator only): the audit rows of one date. dateString = 'yyyy-MM-dd'.
 * Returns { date, sheetName, columns: [{key,label,kind}], rows: [[cell,...]], rowNums: [sheet row of each row],
 *           found, truncated, info: { dataRows, earliestDate, latestDate, recent: [{date,count}], filterColumn } }.
 * `info` tells the page what the sheet holds, so an empty day can point to the dates that do have rows.
 * Cached for 5 minutes (pass force = true to re-read the sheet).
 */
function getAuditRecordsForDate(dateString, force) {
  auditAssertAdmin_();
  const target = String(dateString || "").trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(target)) throw new Error("Invalid date.");
  const cacheKey = "audit_rec_v8_" + target;
  if (!force) {
    const hit = cacheGetBig_(cacheKey);
    if (hit) return hit;
  }

  const ss = SpreadsheetApp.openById(auditFileId_());
  const tz = ss.getSpreadsheetTimeZone() || Session.getScriptTimeZone();
  const sheet = auditResolveSheet_(ss);
  const lastRow = sheet.getLastRow();
  const result = { date: target, sheetName: sheet.getName(), columns: [], rows: [], rowNums: [], found: 0, truncated: false,
                   info: { dataRows: 0, earliestDate: "", latestDate: "", recent: [], filterColumn: "" } };
  if (lastRow < 2) return result;

  const meta = auditHeaderInfo_(sheet);
  const cols = meta.cols;
  const paidCol = cols.filter(function(c) { return c.key === "paid"; })[0];
  const filterIdx = meta.auditIdx !== -1 ? meta.auditIdx : (paidCol ? paidCol.idx : -1);
  if (filterIdx === -1 || !cols.length) throw new Error("The '" + sheet.getName() + "' sheet has no Audt Date / Date Paid column.");
  result.columns = cols.map(function(c) { return { key: c.key, label: c.label, kind: c.kind }; });
  result.info.filterColumn = meta.auditIdx !== -1 ? "Audt Date" : "Date Paid";

  // 1) which rows belong to the date (reads just that one column) + which dates the sheet holds
  const dates = sheet.getRange(meta.hdrRow + 1, filterIdx + 1, lastRow - meta.hdrRow, 1).getValues();
  const hits = [];
  const counts = {};
  let dated = 0;
  for (let i = 0; i < dates.length; i++) {
    const k = auditDateKey_(dates[i][0], tz);
    if (!k) continue;
    dated++;
    counts[k] = (counts[k] || 0) + 1;
    if (k === target) hits.push(meta.hdrRow + 1 + i);
  }
  const keys = Object.keys(counts).sort();
  result.info.dataRows = dated;
  result.info.earliestDate = keys[0] || "";
  result.info.latestDate = keys[keys.length - 1] || "";
  result.info.recent = keys.slice(-6).reverse().map(function(k) { return { date: k, count: counts[k] }; });

  result.found = hits.length;
  const use = hits.slice(0, 600);
  result.truncated = hits.length > use.length;

  // 2) read those rows (in runs of neighbouring rows) for the columns we show
  if (use.length) {
    const minC = Math.min.apply(null, cols.map(function(c) { return c.idx; }));
    const maxC = Math.max.apply(null, cols.map(function(c) { return c.idx; }));
    const runs = [];
    use.forEach(function(r) {
      const last = runs[runs.length - 1];
      if (last && r === last.end + 1) last.end = r; else runs.push({ start: r, end: r });
    });
    runs.forEach(function(run) {
      const rng = sheet.getRange(run.start, minC + 1, run.end - run.start + 1, maxC - minC + 1);
      const vals = rng.getValues();
      const forms = rng.getFormulas();
      for (let i = 0; i < vals.length; i++) {
        result.rowNums.push(run.start + i);
        result.rows.push(cols.map(function(c) {
          const v = vals[i][c.idx - minC];
          if (c.kind === "media") return auditMediaItems_(v, forms[i][c.idx - minC]);
          return auditDisplay_(c, v, tz);
        }));
      }
    });
  }

  auditAttachDeliveryMedia_(result, force);                       // Media / Media2 / Media3 from LavarSiteDb2_Pickup > Delivery, by JO#
  Logger.log("Audit records " + target + ": " + result.found + " rows from '" + sheet.getName() + "' (" + result.info.dataRows + " dated rows, latest " + result.info.latestDate + ")");
  gcaAttachChecks_(result, tz);                              // GCash check for every G-Cash row (Gcash-6 vs LavarPOSRaw)
  if (result.found) cachePutBig_(cacheKey, result, 300);   // empty days are not cached
  return result;
}

// ---------------- editing + audit trail ----------------

// 'MM/dd/yyyy', 'MM/dd/yyyy h:mm AM', 'yyyy-MM-dd' or 'yyyy-MM-dd HH:mm' -> { date, key, hasTime } (or null)
function auditParseDateInput_(s, tz) {
  const t = String(s == null ? "" : s).trim();
  let y, mo, d, hh = 0, mi = 0, hasTime = false;
  let m = t.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})(?:\s+(\d{1,2}):(\d{2})\s*([AaPp][Mm])?)?$/);
  if (m) {
    y = parseInt(m[3], 10); if (y < 100) y += 2000;
    mo = parseInt(m[1], 10); d = parseInt(m[2], 10);
    if (m[4] !== undefined) {
      hasTime = true; hh = parseInt(m[4], 10); mi = parseInt(m[5], 10);
      const ap = (m[6] || "").toLowerCase();
      if (ap === "pm" && hh < 12) hh += 12;
      if (ap === "am" && hh === 12) hh = 0;
    }
  } else {
    m = t.match(/^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{1,2}):(\d{2}))?$/);
    if (!m) return null;
    y = parseInt(m[1], 10); mo = parseInt(m[2], 10); d = parseInt(m[3], 10);
    if (m[4] !== undefined) { hasTime = true; hh = parseInt(m[4], 10); mi = parseInt(m[5], 10); }
  }
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || hh > 23 || mi > 59) return null;
  const chk = new Date(Date.UTC(y, mo - 1, d));
  if (chk.getUTCFullYear() !== y || chk.getUTCMonth() !== mo - 1 || chk.getUTCDate() !== d) return null;     // e.g. 02/31
  const p2 = function(n) { return ("0" + n).slice(-2); };
  const key = y + "-" + p2(mo) + "-" + p2(d);
  return { date: Utilities.parseDate(key + " " + p2(hh) + ":" + p2(mi), tz, "yyyy-MM-dd HH:mm"), key: key, hasTime: hasTime };
}

function auditWithLock_(fn) {
  const lock = LockService.getScriptLock();
  lock.waitLock(15000);
  try { return fn(); } finally { lock.releaseLock(); }
}

/**
 * Admin only: change one cell of an audit row. payload = { rowNum, jo, field: "amount"|"paid"|"type"|"comments", newValue, oldValue, tableDate }
 * - Checks that the row is still that JO and that the value is still what the page showed (nobody else changed it).
 * - Date Paid on another day also moves the row to that day (its Audt Date is set to it).
 * - Every change is ADDED to the END of the "Audit Trail" cell of that same row; what is already in the cell is never
 *   removed:  "[MM/dd/yyyy h:mm a] Column: old -> new (user)".  Nothing is written unless the trail can be added too.
 * @returns {{field, value, changed, movedTo, lines: string[]}}
 */
function editAuditRecord(payload) {
  const me = auditAssertAdmin_();
  const field = String((payload && payload.field) || "");
  if (auditEditableKeys_().indexOf(field) === -1) throw new Error("This column cannot be edited.");
  const rowNum = parseInt(payload && payload.rowNum, 10);
  if (!(rowNum >= 2)) throw new Error("Missing row.");
  const jo = String((payload && payload.jo) || "").trim();
  if (!jo) throw new Error("Missing JO#.");
  const newRaw = String(payload && payload.newValue != null ? payload.newValue : "").trim();
  const oldSeen = String(payload && payload.oldValue != null ? payload.oldValue : "").trim();
  const who = me || "unknown";

  const out = auditWithLock_(function() {
    const ss = SpreadsheetApp.openById(auditFileId_());
    const tz = ss.getSpreadsheetTimeZone() || Session.getScriptTimeZone();
    const sheet = auditResolveSheet_(ss);
    const meta = auditHeaderInfo_(sheet);
    const byKey = {};
    meta.cols.forEach(function(c) { byKey[c.key] = c; });
    if (!byKey.jo || !byKey[field]) throw new Error("The audit sheet is missing the JO# or the '" + field + "' column.");
    if (rowNum > sheet.getLastRow()) throw new Error("That row no longer exists. Refresh the table.");

    const row = sheet.getRange(rowNum, 1, 1, meta.lastCol).getValues()[0];
    if (String(row[byKey.jo.idx]).trim().toUpperCase() !== jo.toUpperCase()) {
      throw new Error("The sheet changed: that row is now " + String(row[byKey.jo.idx]).trim() + ", not " + jo + ". Refresh the table.");
    }
    const col = byKey[field];
    const curDisplay = auditDisplay_(col, row[col.idx], tz);
    if (String(curDisplay).trim() !== oldSeen) {
      throw new Error("This value was changed since the table loaded (it is now '" + curDisplay + "'). Refresh the table.");
    }

    // ---- work out the new value (nothing is written yet) ----
    const changes = [];
    const writes = [];                     // [1-based column, value] besides the edited cell
    let movedTo = "";
    let newCellValue;
    let newDisplay;

    if (field === "amount") {
      const n = parseFloat(newRaw.replace(/[^0-9.\-]/g, ""));
      if (isNaN(n) || n < 0 || n > 10000000) throw new Error("Enter a valid amount.");
      newCellValue = Math.round(n * 100) / 100;
      newDisplay = newCellValue;
    } else if (field === "type") {
      if (newRaw.length > 40) throw new Error("Pay Type is too long (max 40 characters).");
      newCellValue = newRaw; newDisplay = newRaw;
    } else if (field === "comments") {
      if (newRaw.length > 1000) throw new Error("Comments are too long (max 1000 characters).");
      newCellValue = newRaw; newDisplay = newRaw;
    } else {                                                        // paid
      const p = auditParseDateInput_(newRaw, tz);
      if (!p) throw new Error("Enter Date Paid as MM/DD/YYYY or MM/DD/YYYY h:mm AM.");
      const existing = row[col.idx];
      newCellValue = existing instanceof Date ? p.date : Utilities.formatDate(p.date, tz, p.hasTime ? "MM/dd/yyyy h:mm a" : "MM/dd/yyyy");
      newDisplay = auditFmtDate_(p.date, tz, true);
      const oldKey = auditDateKey_(existing, tz);
      if (oldKey && oldKey !== p.key && meta.auditIdx !== -1) {     // a different day: the whole row moves to that day
        const aCell = row[meta.auditIdx];
        const aNew = auditUsDate_(p.key);
        writes.push([meta.auditIdx + 1, aCell instanceof Date ? Utilities.parseDate(p.key + " 00:00", tz, "yyyy-MM-dd HH:mm") : aNew]);
        changes.push({ column: "Audt Date", old: auditFmtDate_(aCell, tz, false), now: aNew, auto: true });
        movedTo = p.key;
      }
    }

    if (String(newDisplay) === String(curDisplay) && !movedTo) {
      return { field: field, value: curDisplay, changed: false, movedTo: "", lines: [] };
    }
    changes.unshift({ column: col.label, old: String(curDisplay), now: String(newDisplay) });

    // ---- the new Audit Trail lines, added after whatever the row's Audit Trail cell already holds ----
    const stamp = Utilities.formatDate(new Date(), tz, "MM/dd/yyyy h:mm a");
    const lines = changes.map(function(c) {
      return "[" + stamp + "] " + c.column + ": " + (c.old === "" ? "(blank)" : c.old) + " → " + (c.now === "" ? "(blank)" : c.now) + " (" + who + ")" + (c.auto ? " [auto]" : "");
    });
    let trailIdx = meta.trailIdx;
    const makeHeader = trailIdx === -1;                              // no "Audit Trail" column yet: add one at the end
    if (makeHeader) trailIdx = meta.lastCol;
    const trailCell = sheet.getRange(rowNum, trailIdx + 1);
    let prev = "";
    if (!makeHeader) {
      if (trailCell.getFormula && trailCell.getFormula()) {
        throw new Error("The Audit Trail cell of this row holds a formula. Nothing was changed, so the formula is not overwritten.");
      }
      prev = String(trailCell.getValue() == null ? "" : trailCell.getValue());
    }
    const combined = prev ? prev + "\n" + lines.join("\n") : lines.join("\n");
    if (combined.length > 49000) throw new Error("The Audit Trail cell of this row is full (50,000 character limit). Nothing was changed.");

    // ---- all checks passed: write the edit and the trail together ----
    sheet.getRange(rowNum, col.idx + 1).setValue(newCellValue);
    writes.forEach(function(w) { sheet.getRange(rowNum, w[0]).setValue(w[1]); });
    if (makeHeader) sheet.getRange(meta.hdrRow, trailIdx + 1).setValue("Audit Trail").setFontWeight("bold");
    trailCell.setValue(combined);
    SpreadsheetApp.flush();
    return { field: field, value: newDisplay, changed: true, movedTo: movedTo, lines: lines };
  });

  // the cached lists of the affected days are out of date now
  const tdate = String((payload && payload.tableDate) || "").trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(tdate)) cacheRemoveBig_("audit_rec_v8_" + tdate);
  if (out.movedTo) cacheRemoveBig_("audit_rec_v8_" + out.movedTo);
  return out;
}

// ---------------- customer window: cached data for the browser ----------------
// The Audit tab keeps a copy of two lists in the browser (IndexedDB) and only asks the server whether they changed:
//   Combined (Freebie file): rows where column J = "SERVICE NAME" (one row per JO), columns B:H, L, R (+ V for matching).
//            Signature = latest date in column D, latest date in column R, and the row count.
//   Gcash (LavarPOSRaw):     GCash transactions only (no Other Online Banking). Signature = latest Transaction Date (col A) + row count.

function auditLatest_(vals) {            // latest date in a column of values (Dates or date text); 0 when there is none
  let m = 0;
  for (let i = 0; i < vals.length; i++) {
    const v = vals[i][0];
    let t = 0;
    if (v instanceof Date) t = v.getTime();
    else if (typeof v === "string" && /\d{1,2}\/\d{1,2}\/\d{2,4}/.test(v)) t = Date.parse(v) || 0;
    if (t > m) m = t;
  }
  return m;
}

/**
 * Admin only: has anything changed? Quick check used before the browser reuses its saved copies.
 * Returns { combined: { maxD, maxR, lastRow }, gcash: { maxA, lastRow }, combinedError?, gcashError? } (cached 60 s on the server).
 */
function getAuditCacheSignatures() {
  auditAssertAdmin_();
  const cacheKey = "audit_sig_v1";
  const hit = cacheGetBig_(cacheKey);
  if (hit) return hit;
  const out = {};
  try {
    const sh = SpreadsheetApp.openById("1lgYM5Vi5Atkn2mB28ONnvWVXzNNBTOkCrD2OeSec-bA").getSheetByName("Combined");   // Freebie > Combined
    if (!sh) throw new Error("There is no 'Combined' sheet.");
    const last = sh.getLastRow();
    out.combined = { maxD: auditLatest_(sh.getRange(2, 4, Math.max(last - 1, 1), 1).getValues()),
                     maxR: auditLatest_(sh.getRange(2, 18, Math.max(last - 1, 1), 1).getValues()), lastRow: last };
  } catch (e) { out.combinedError = String(e.message || e); }
  try {
    const sh = SpreadsheetApp.openById("1PHoO3BshSXkv7ExXPiT3DfpTLADzCbSp3Aa0qkZT8W0").getSheetByName("Gcash");        // LavarPOSRaw > Gcash
    if (!sh) throw new Error("There is no 'Gcash' sheet.");
    const last = sh.getLastRow();
    out.gcash = { maxA: auditLatest_(sh.getRange(2, 1, Math.max(last - 1, 1), 1).getValues()), lastRow: last };
  } catch (e) { out.gcashError = String(e.message || e); }
  cachePutBig_(cacheKey, out, 60);
  return out;
}

// a date cell as text: with the time of day when it has one
function auditFmtAny_(v, tz) {
  if (!(v instanceof Date)) return String(v == null ? "" : v).trim();
  const hm = Utilities.formatDate(v, tz, "HH:mm");
  return Utilities.formatDate(v, tz, hm !== "00:00" ? "MM/dd/yyyy HH:mm" : "MM/dd/yyyy");
}

/**
 * Admin only: one slice (sheet rows startRow..endRow) of the customer-JO list for the browser cache.
 * Keeps only rows where column J = "SERVICE NAME" (the JO's own row) and returns
 * [Date(B), JOR(C), DATECreatedR(D), CustomerNameR(E), DATE CREATED(F), JO#(G), CUSTOMER(H), TOTAL AMOUNT(L), DATE PAID(R), Corrected Names(V)].
 */
function getCombinedRows(startRow, endRow) {
  auditAssertAdmin_();
  const s = Math.max(2, parseInt(startRow, 10) || 2);
  const e = parseInt(endRow, 10) || 0;
  if (e < s || e - s > 40000) throw new Error("Bad row range.");
  const ss = SpreadsheetApp.openById("1lgYM5Vi5Atkn2mB28ONnvWVXzNNBTOkCrD2OeSec-bA");
  const tz = ss.getSpreadsheetTimeZone() || Session.getScriptTimeZone();
  const sh = ss.getSheetByName("Combined");
  if (!sh) throw new Error("There is no 'Combined' sheet in the Freebie file.");
  if (!/service name/i.test(String(sh.getRange(1, 10).getValue()))) throw new Error("Column J of 'Combined' is not SERVICE NAME any more - the columns moved.");
  const to = Math.min(e, sh.getLastRow());
  const out = { columns: ["Date", "JOR", "DATECreatedR", "CustomerNameR", "DATE CREATED", "JO#", "CUSTOMER", "TOTAL AMOUNT", "DATE PAID"], rows: [], from: s, to: to };
  if (to < s) return out;
  const vals = sh.getRange(s, 2, to - s + 1, 21).getValues();           // columns B..V
  for (let i = 0; i < vals.length; i++) {
    const r = vals[i];
    if (String(r[8]).trim().toUpperCase() !== "SERVICE NAME") continue;   // J
    const amt = typeof r[10] === "number" ? r[10] : parseFloat(String(r[10]).replace(/[^0-9.\-]/g, ""));
    out.rows.push([
      auditFmtAny_(r[0], tz), String(r[1]).trim(), auditFmtAny_(r[2], tz), String(r[3]).trim(), auditFmtAny_(r[4], tz),
      String(r[5]).trim(), String(r[6]).trim(), isNaN(amt) ? String(r[10]).trim() : amt, auditFmtAny_(r[16], tz), String(r[20]).trim()
    ]);
  }
  return out;
}

/**
 * Admin only: one slice (sheet rows startRow..endRow) of the GCash transactions for the browser cache.
 * GCash transfers only: rows without a mobile Source Number, and Other Online Banking rows, are left out.
 * Returns [Transaction Date, Source Number, Transaction #, Amount Paid, 6Digit, From Audit, From Delivery, Corrected Name].
 */
function getGcashRows(startRow, endRow) {
  auditAssertAdmin_();
  const s = Math.max(2, parseInt(startRow, 10) || 2);
  const e = parseInt(endRow, 10) || 0;
  if (e < s || e - s > 40000) throw new Error("Bad row range.");
  const ss = SpreadsheetApp.openById("1PHoO3BshSXkv7ExXPiT3DfpTLADzCbSp3Aa0qkZT8W0");
  const tz = ss.getSpreadsheetTimeZone() || Session.getScriptTimeZone();
  const sh = ss.getSheetByName("Gcash");
  if (!sh) throw new Error("There is no 'Gcash' sheet in LavarPOSRaw.");
  const hdr = sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0];
  const find = function(re) { return hdr.findIndex(function(h) { return re.test(String(h).trim()); }); };
  const ix = {
    date: find(/^transaction date/i), source: find(/^source n/i), txn: find(/^transaction n/i), paid: find(/^amount paid/i),
    corrected: find(/^corrected/i), six: find(/^6\s?digit/i), fromAudit: find(/^from aud/i), fromDel: find(/^from del/i),
    transfer: find(/^transfer$/i), from: find(/^from$/i), dateInt: find(/^date int/i)
  };
  if (ix.corrected === -1) throw new Error("The Gcash sheet has no 'Corrected Name' column.");
  const to = Math.min(e, sh.getLastRow());
  const out = { columns: ["Transaction Date", "Source Number", "Transaction #", "Amount Paid", "6Digit", "From Audit", "From Delivery"], rows: [], from: s, to: to };
  if (to < s) return out;
  const width = Math.max.apply(null, Object.keys(ix).map(function(k) { return ix[k] + 1; }));
  const phone = function(v) { const d = String(v == null ? "" : v).replace(/\D/g, ""); return d.length >= 10 ? "0" + d.slice(-10) : ""; };
  const text = function(v) { return String(v == null ? "" : v).trim(); };
  sh.getRange(s, 1, to - s + 1, width).getValues().forEach(function(r) {
    const name = text(r[ix.corrected]);
    if (!name) return;
    const src = ix.source !== -1 ? phone(r[ix.source]) : "";
    if (ix.source !== -1 && !src) return;                                       // GCash transfers come from a mobile number
    if (/bank|online/i.test((ix.transfer !== -1 ? text(r[ix.transfer]) : "") + " " + (ix.from !== -1 ? text(r[ix.from]) : ""))) return;
    const d = r[ix.date !== -1 ? ix.date : (ix.dateInt !== -1 ? ix.dateInt : 0)];
    out.rows.push([
      d instanceof Date ? Utilities.formatDate(d, tz, "MM/dd/yyyy") : text(d), src,
      ix.txn !== -1 ? text(r[ix.txn]) : "",
      ix.paid !== -1 ? (typeof r[ix.paid] === "number" ? r[ix.paid] : text(r[ix.paid])) : "",
      ix.six !== -1 ? text(r[ix.six]) : "", ix.fromAudit !== -1 ? text(r[ix.fromAudit]) : "", ix.fromDel !== -1 ? text(r[ix.fromDel]) : "",
      name
    ]);
  });
  return out;
}

// ---------------- daily summary: week-to-date and month-to-date totals ----------------

/**
 * Admin only: totals for the Daily Summary of the Audit tab, for the date dateString ('yyyy-MM-dd').
 *  wtdPaymentsCash  = payments entered in the portal (Payments sheet, Entry after audit NOT ticked) from Monday to that date
 *  wtdPosCash       = Audit-sheet rows with pay type cash, audit date Monday .. that date
 *  mtdPosCashGcash  = Audit-sheet rows with pay type cash or G-Cash, audit date 1st of the month .. that date
 */
function getAuditPeriodTotals(dateString) {
  auditAssertAdmin_();
  const target = String(dateString || "").trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(target)) throw new Error("Invalid date.");
  const cacheKey = "audit_period_v1_" + target;
  const hit = cacheGetBig_(cacheKey);
  if (hit) return hit;

  const p = target.split("-").map(Number);
  const d = new Date(Date.UTC(p[0], p[1] - 1, p[2]));
  const mon = new Date(d.getTime() - ((d.getUTCDay() + 6) % 7) * 86400000);
  const weekStart = mon.toISOString().slice(0, 10);
  const monthStart = target.slice(0, 8) + "01";
  const round2 = function(n) { return Math.round(n * 100) / 100; };

  // payments entered in the portal
  let wtdPayments = 0;
  const pay = SpreadsheetApp.openById("1Z5AYTJe6GH0V5zF2-l0E48Oy9dwDezuVv-KTPc8GdH8").getSheetByName("Payments");
  if (pay && pay.getLastRow() >= 2) {
    pay.getRange(2, 2, pay.getLastRow() - 1, 8).getValues().forEach(function(r) {       // B..I : Date, Type, JO#, Customer, Amount, Comments, UniqueID, EAU
      const k = dateKey_(r[0]);
      if (!k || k < weekStart || k > target) return;
      if (r[7] === true || String(r[7]).toLowerCase() === "true") return;                // entry after audit is reported separately
      const n = typeof r[4] === "number" ? r[4] : parseFloat(String(r[4]).replace(/[^0-9.\-]/g, ""));
      if (!isNaN(n)) wtdPayments += n;
    });
  }

  // POS side: the Audit sheet
  let wtdPos = 0, mtdPos = 0;
  const ss = SpreadsheetApp.openById(auditFileId_());
  const tz = ss.getSpreadsheetTimeZone() || Session.getScriptTimeZone();
  const sheet = auditResolveSheet_(ss);
  const lastRow = sheet.getLastRow();
  if (lastRow >= 2) {
    const meta = auditHeaderInfo_(sheet);
    const by = {};
    meta.cols.forEach(function(c) { by[c.key] = c; });
    if (meta.auditIdx !== -1 && by.amount && by.type) {
      const n = lastRow - meta.hdrRow;
      const col = function(idx) { return sheet.getRange(meta.hdrRow + 1, idx + 1, n, 1).getValues(); };
      const dates = col(meta.auditIdx), amts = col(by.amount.idx), types = col(by.type.idx);
      for (let i = 0; i < n; i++) {
        const k = auditDateKey_(dates[i][0], tz);
        if (!k || k < monthStart || k > target) continue;
        const ty = String(types[i][0]).trim().toLowerCase();
        const isCash = ty === "cash", isG = /g-?\s?cash/.test(ty);
        const a = typeof amts[i][0] === "number" ? amts[i][0] : parseFloat(String(amts[i][0]).replace(/[^0-9.\-]/g, ""));
        if (isNaN(a)) continue;
        if (isCash || isG) mtdPos += a;
        if (isCash && k >= weekStart) wtdPos += a;
      }
    }
  }
  const res = { date: target, weekStart: weekStart, monthStart: monthStart, wtdPaymentsCash: round2(wtdPayments), wtdPosCash: round2(wtdPos), mtdPosCashGcash: round2(mtdPos) };
  cachePutBig_(cacheKey, res, 60);
  return res;
}

/** Admin only: Revoke ALL active unlocks across the entire system. */
function adminRelockAll(user, pass) {
  if (!checkLogin(user, pass)) throw new Error("Invalid admin credentials.");
  
  const sheet = SpreadsheetApp.openById("1Z5AYTJe6GH0V5zF2-l0E48Oy9dwDezuVv-KTPc8GdH8")
    .getSheetByName("EditUnlocks");
    
  if (sheet) {
    const lastRow = sheet.getLastRow();
    if (lastRow >= 2) {
      const rows = sheet.getRange(2, 1, lastRow - 1, 6).getValues();
      const now = new Date();
      let changed = false;
      
      const revoked = rows.map(function(r) {
        // If the RevokedAt column (index 5) is blank, we revoke it now
        if (!r[5]) { 
          changed = true; 
          return [now]; 
        }
        return [r[5]];
      });
      
      if (changed) {
        sheet.getRange(2, 6, revoked.length, 1).setValues(revoked); // Batch write the revoke timestamps
        SpreadsheetApp.flush();
      }
    }
  }
  return true;
}

/**
 * Checks the POS status for a specific list of JO numbers.
 * Target: 1lgYM5Vi5Atkn2mB28ONnvWVXzNNBTOkCrD2OeSec-bA (Combined)
 * Rules: JO lookup is Col C (Index 2). Require Col K (Index 10) = "Amount". Check Col R (Index 17).
 */
/**
 * Checks the POS status for a specific list of JO numbers.
 * Target: 1lgYM5Vi5Atkn2mB28ONnvWVXzNNBTOkCrD2OeSec-bA (Combined)
 * Rules: JO lookup is Col C (Index 2). Master row is Col J="SERVICE NAME" or Col K="AMOUNT". Check Col R (Index 17).
 */
function getPosStatuses(joList) {
  if (!joList || joList.length === 0) return {};
  
  const ss = SpreadsheetApp.openById("1lgYM5Vi5Atkn2mB28ONnvWVXzNNBTOkCrD2OeSec-bA");
  const sheet = ss.getSheetByName("Combined");
  if (!sheet) return {};
  
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return {};
  
  // Fetch columns A through R (1 to 18)
  const data = sheet.getRange(2, 1, lastRow - 1, 18).getValues();
  
  // Use a Set for fast matching and ensure everything is trimmed and uppercase
  const joSet = new Set();
  joList.forEach(jo => joSet.add(String(jo).trim().toUpperCase()));
  
  const results = {};
  
  for (let i = 0; i < data.length; i++) {
    const row = data[i];
    const joNumber = String(row[2]).trim().toUpperCase(); // Col C (JOR)
    
    if (joSet.has(joNumber)) {
      const colJ = String(row[9]).trim().toUpperCase();  // Col J (SERVICE NAME)
      const colK = String(row[10]).trim().toUpperCase(); // Col K (AMOUNT)
      
      // Identify the master row for the JO perfectly
      if (colJ === "SERVICE NAME" || colK === "AMOUNT") {
        const colR = row[17]; // Col R (DATE PAID)
        
        // This uses the exact same logic as your system's existing isUnpaidInPos_() function
        // It catches "[UNPAID]", "UNPAID", or " [UNPAID] " while ignoring case.
        const isUnpaid = /^\[?\s*unpaid\s*\]?$/i.test(String(colR == null ? "" : colR).trim());
        
        if (isUnpaid) {
          results[joNumber] = "UNPAID";
        } else {
          // If it contains a date (like 9/14/2026) or anything else, it is considered PAID
          results[joNumber] = "PAID";
        }
      }
    }
  }
  
  return results;
}

// Fetch JOs and Amounts from the Audit Sheet
function getAuditData() {
  try {
    const ss = SpreadsheetApp.openById("1sNFv4EZney928hLz8zSjY6i7buAPG4DOHP0l1VF2Mcs");
    const sheet = ss.getSheetByName("Audit");
    if (!sheet) return {};
    
    const lastRow = sheet.getLastRow();
    if (lastRow < 2) return {};
    
    const data = sheet.getRange(2, 2, lastRow - 1, 4).getValues();
    
    const auditMap = {};
    data.forEach(r => {
      // --> CHANGED: Added .replace(/#/g, '') to strip hashtags
      const jo = String(r[0]).replace(/#/g, '').trim().toLowerCase(); 
      const amt = parseFloat(r[3]) || 0;            
      if (jo) {
        auditMap[jo] = amt;
      }
    });
    
    return auditMap;
  } catch (e) {
    Logger.log("Error fetching Audit data: " + e);
    return {};
  }
}

/**
 * Fetches POS Cash records from the 'Combined' sheet for a specific active portal date.
 */
function getPOSCashRecordsFromCombined(activeDate) {
  const ss = SpreadsheetApp.openById("1lgYM5Vi5Atkn2mB28ONnvWVXzNNBTOkCrD2OeSec-bA");
  const sheet = ss.getSheetByName("Combined");
  
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return [];
  
  const data = sheet.getRange(2, 1, lastRow - 1, sheet.getLastColumn()).getValues();
  const matchedRecords = [];
  
  const targetDateFormatted = Utilities.formatDate(new Date(activeDate), Session.getScriptTimeZone(), "yyyy-MM-dd");

  for (let i = 0; i < data.length; i++) {
    const row = data[i];
    const joNumber = String(row[2]).trim(); // Col C (Index 2) = JO#
    const rawDatePaid = row[17];            // Col R (Index 17) = Date Paid
    
    // Adjust these index numbers based on where Amount and Customer are in the 'Combined' sheet
    const amount = row[3];                  // e.g., Col D = Amount
    const customer = row[4];                // e.g., Col E = Customer Name
    
    if (!joNumber || !rawDatePaid) continue;
    
    const datePaidFormatted = (rawDatePaid instanceof Date) 
      ? Utilities.formatDate(rawDatePaid, Session.getScriptTimeZone(), "yyyy-MM-dd")
      : String(rawDatePaid).trim(); 

    // STRICT MATCH: Active Portal Date === Col R
    if (datePaidFormatted === targetDateFormatted) {
       matchedRecords.push({
         jo: joNumber,
         datePaid: datePaidFormatted,
         amount: parseFloat(amount) || 0,
         customer: customer
       });
    }
  }
  return matchedRecords;
}


/**
 * Fetches Audit records from 'Lavarauditfile' strictly for CASH payments 
 * matching the active portal date.
 */
function getReconciliationAuditData(activeDate) {
  const ss = SpreadsheetApp.openById("1sNFv4EZney928hLz8zSjY6i7buAPG4DOHP0l1VF2Mcs");
  const sheet = ss.getSheetByName("Audit");
  
  if (!sheet) return [];
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return [];
  
  // FETCH 7 COLUMNS (A through G) to ensure we reach the 'Pay Type' column
  const data = sheet.getRange(2, 1, lastRow - 1, 7).getValues();
  const targetDateFormatted = Utilities.formatDate(new Date(activeDate), Session.getScriptTimeZone(), "yyyy-MM-dd");
  
  const matchedRecords = [];
  
  for (let i = 0; i < data.length; i++) {
    const row = data[i];
    
    // Map data to the exact columns shown in Lavarauditfile
    const rawDate = row[0]; // Col A (Index 0): Audit Date
    const joNumber = String(row[1]).trim(); // Col B (Index 1): JOR
    const customer = String(row[3] || '').trim(); // Col D (Index 3): Name
    const amount = parseFloat(String(row[4]).replace(/[^0-9.\-]/g, '')) || 0; // Col E (Index 4): Amount
    const payType = String(row[6] || '').trim().toLowerCase(); // Col G (Index 6): Pay Type
    
    if (!joNumber || !rawDate) continue;
    
    // STRICT CHECK 1: Must be Cash payment in Column G
    if (payType !== 'cash') continue;
    
    const dateFormatted = (rawDate instanceof Date) 
      ? Utilities.formatDate(rawDate, Session.getScriptTimeZone(), "yyyy-MM-dd")
      : String(rawDate).trim();
    
    // STRICT CHECK 2: Active Portal Date === Col A (Audit Date)
    if (dateFormatted === targetDateFormatted) {
      matchedRecords.push({
        jo: joNumber,
        amount: amount,
        customer: customer || 'N/A'
      });
    }
  }
  
  return matchedRecords;
}


// ============================================================
// GCASH AUDIT (administrator tab "GCash Audit")
// Audit sheet of the Lavarauditfile spreadsheet, G-Cash rows:
//   1. Column I must have its formula (rows with a JO#)
//   2. Pay Type (col G) = G-Cash, Date Paid in the picked range
//   3. Col I empty                 -> "No GCash screenshot"
//   4. Col I filled and length > 6 -> look it up in LavarPOSRaw: Gcash col G and Other Online Banking col B
//   5. Found                       -> "Found in Gcash Report"
//   6. Not found                   -> "Not Found in Gcash Report"
//   (Col I filled, 6 characters or less -> "Short ref", not looked up)
// Read-only, except fixAuditColIFormulasPortal() which only runs from its button.
// ============================================================
const GCA_POSRAW_ID = "1PHoO3BshSXkv7ExXPiT3DfpTLADzCbSp3Aa0qkZT8W0";   // LavarPOSRaw

function getGcashAuditPortalData(fromIso, toIso, token) {
  auditAssertAdmin_();
  gcaRequireSession_(token);
  const ss = SpreadsheetApp.openById(auditFileId_());
  const tz = ss.getSpreadsheetTimeZone() || Session.getScriptTimeZone();
  const from = gcaIso_(fromIso), to = gcaIso_(toIso);

  const ash = ss.getSheetByName("Audit");
  if (!ash) throw new Error("Sheet 'Audit' not found in the Lavarauditfile spreadsheet.");
  const n = ash.getLastRow() - 1;
  const aVals = n > 0 ? ash.getRange(2, 1, n, 9).getValues() : [];   // A..I
  const iForm = n > 0 ? ash.getRange(2, 9, n, 1).getFormulas() : [];

  // Step 1: col I formula check (rows with a JO#)
  let blankNoFormula = 0;
  const typedRows = [];
  for (let f = 0; f < aVals.length; f++) {
    if (!String(aVals[f][1]).trim() || iForm[f][0]) continue;
    if (String(aVals[f][8]).trim() === "") blankNoFormula++;
    else typedRows.push(f + 2);
  }

  // Lookup lists
  const pos = SpreadsheetApp.openById(GCA_POSRAW_ID);
  const idx = {};
  const maxG = gcaLoad_(pos.getSheetByName("Gcash"), 7, 1, 8, 10, "Gcash", idx);                       // A date, G ref, H amount, J name
  const maxO = gcaLoad_(pos.getSheetByName("Other Online Banking"), 2, 1, 3, 4, "Other Online Banking", idx); // A date, B ref, C amount, D bank
  const gList = Object.keys(idx).map(k => idx[k]);

  const jvMap = gcaJoVerifyMap_();

  // Steps 2-6
  const rows = [];
  for (let k = 0; k < aVals.length; k++) {
    const r = aVals[k];
    if (!/g-?cash/i.test(String(r[6]))) continue;
    const paid = gcaToDate_(r[5]) || gcaToDate_(r[0]);
    if (!paid) continue;
    const pd = gcaDay_(paid);
    if (pd < from || pd > to) continue;

    const fix = jvMap[auditJoKey_(r[1])];
    const colI = String(r[8]).trim();
    const ref = fix && fix.fixRef ? fix.fixRef : colI;              // ref corrected by hand wins over col I
    let status, info = null;
    if (!ref) status = "NOSHOT";
    else if (ref.length <= 6) status = "SHORT";
    else { info = idx[gcaKey_(ref)] || null; status = info ? "FOUND" : "NOTFOUND"; }

    rows.push({
      auditRow: k + 2,
      jo: String(r[1]),
      customer: String(r[3]),
      amount: r[4],
      paid: Utilities.formatDate(paid, tz, "M/d/yyyy h:mm a"),
      paidTs: paid.getTime(),
      ref: ref,
      refOrig: fix && fix.fixRef ? colI : null,
      refFixInfo: fix && fix.fixRef ? fix.fixInfo : "",
      status: status,
      noFormula: !iForm[k][0],
      src: info ? info.src : "",
      matchKey: info ? info.n : "",
      gDate: info && info.date ? Utilities.formatDate(info.date, tz, "M/d/yyyy") : "",
      gAmount: info ? info.amount : "",
      gName: info ? info.name : ""
    });
  }

  // Several JOs paid with one ref (e.g. associated in the Delivery Chat): every Audit row with a real ref counts, not only the day on screen
  const refJos = {};
  for (let k = 0; k < aVals.length; k++) {
    const jk = auditJoKey_(aVals[k][1]);
    if (!jk) continue;
    const fx = jvMap[jk];
    const rf = gcaKey_(fx && fx.fixRef ? fx.fixRef : String(aVals[k][8]).trim());
    if (!rf || rf.length <= 6 || /^NOREF/i.test(rf)) continue;
    (refJos[rf] = refJos[rf] || {})[String(aVals[k][1]).trim()] = true;
  }
  rows.forEach(x => {
    const rf = gcaKey_(x.ref);
    const others = rf && refJos[rf] ? Object.keys(refJos[rf]).filter(j => auditJoKey_(j) !== auditJoKey_(x.jo)) : [];
    if (others.length) x.sharedWith = others.slice(0, 30);
  });

  const used = {};
  rows.forEach(x => { if (x.matchKey) used[x.matchKey] = true; });
  rows.forEach(x => { if (x.status === "NOTFOUND") x.hints = gcaHints_(x, gList, used, tz); });
  rows.sort((a, b) => b.paidTs - a.paidTs);

  // Manual check per JO# (verified flag + note), from the GcashAuditJO sheet
  rows.forEach(x => { const v = jvMap[auditJoKey_(x.jo)]; if (v) x.jv = v; });

  // Media / Media2 / Media3 photos from LavarSiteDb2_Pickup > Delivery, by JO#
  let mediaError = "";
  try {
    const dm = auditDeliveryMediaMap_(false);
    rows.forEach(x => {
      const hit = dm[auditJoKey_(x.jo)];
      x.media = [0, 1, 2].map(j => {
        const out = [], seen = {};
        (hit ? hit[j] : []).forEach(raw => auditMediaItems_(raw, "").forEach(it => {
          const id = it.full || it.text;
          if (!seen[id]) { seen[id] = true; out.push(it); }
        }));
        return out;
      });
    });
  } catch (e) { mediaError = String(e && e.message || e); }

  return {
    rows: rows,
    mediaError: mediaError,
    auditFileId: auditFileId_(),
    auditGid: ash.getSheetId(),
    maxGcash: maxG ? Utilities.formatDate(maxG, tz, "M/d/yyyy") : "",
    maxOob: maxO ? Utilities.formatDate(maxO, tz, "M/d/yyyy") : "",
    formula: { blank: blankNoFormula, typed: typedRows.length, typedRows: typedRows.slice(0, 40) },
    exempt: gcaExemptList_(),
    fromLabel: Utilities.formatDate(from, tz, "M/d/yyyy"),
    toLabel: Utilities.formatDate(to, tz, "M/d/yyyy")
  };
}

/** Puts the column I formula back on Audit rows that have a JO# but an empty col I with no formula. Typed values are left alone. */
function fixAuditColIFormulasPortal(token) {
  auditAssertAdmin_();
  gcaRequireSession_(token);
  const ash = SpreadsheetApp.openById(auditFileId_()).getSheetByName("Audit");
  const n = ash.getLastRow() - 1;
  if (n < 1) return 0;
  const vals = ash.getRange(2, 1, n, 9).getValues();
  const forms = ash.getRange(2, 9, n, 1).getFormulasR1C1();
  let tpl = "";
  for (let t = 0; t < forms.length && !tpl; t++) if (forms[t][0]) tpl = forms[t][0];
  if (!tpl) throw new Error("No formula found anywhere in column I to copy from.");

  let fixed = 0, runStart = -1;
  const flush = endIdx => {
    if (runStart < 0) return;
    const len = endIdx - runStart;
    const arr = [];
    for (let a = 0; a < len; a++) arr.push([tpl]);
    ash.getRange(runStart + 2, 9, len, 1).setFormulasR1C1(arr);
    fixed += len;
    runStart = -1;
  };
  for (let i = 0; i < n; i++) {
    const needs = String(vals[i][1]).trim() && !forms[i][0] && String(vals[i][8]).trim() === "";
    if (needs) { if (runStart < 0) runStart = i; } else flush(i);
  }
  flush(n);
  return fixed;
}

function gcaLoad_(sh, refCol, dateCol, amtCol, nameCol, label, idx) {
  if (!sh) return null;
  const last = sh.getLastRow();
  if (last < 2) return null;
  const width = Math.max(refCol, dateCol, amtCol, nameCol);
  const vals = sh.getRange(2, 1, last - 1, width).getValues();
  let max = null;
  for (let i = 0; i < vals.length; i++) {
    const d = gcaToDate_(vals[i][dateCol - 1]);
    if (d && (!max || d > max)) max = d;
    const key = gcaKey_(vals[i][refCol - 1]);
    if (!key || idx[key]) continue;
    idx[key] = { n: key, raw: String(vals[i][refCol - 1]), src: label, date: d,
                 amount: vals[i][amtCol - 1], name: String(vals[i][nameCol - 1]) };
  }
  return max ? gcaDay_(max) : null;
}

/** Digits-only refs lose leading zeros (numbers in sheets drop them); others are upper-cased, spaces removed. */
function gcaKey_(v) {
  const s = String(v).trim().toUpperCase();
  if (!s) return "";
  if (/^\d+$/.test(s)) return s.replace(/^0+/, "") || "0";
  return s.replace(/\s+/g, "");
}

function gcaHints_(row, gList, used, tz) {
  const key = gcaKey_(row.ref);
  const amt = Number(String(row.amount).replace(/,/g, ""));
  const paidDay = gcaDay_(new Date(row.paidTs));
  const typo = [], same = [];
  for (let i = 0; i < gList.length; i++) {
    const g = gList[i];
    if (typo.length < 2 && key.length >= 8 && gcaOneOff_(key, g.n)) typo.push(g);
    if (same.length < 3 && !used[g.n] && g.date &&
        Math.abs(gcaDay_(g.date) - paidDay) <= 2 * 86400000 &&
        Number(String(g.amount).replace(/,/g, "")) === amt) same.push(g);
  }
  const fmt = g => g.raw + " (" + g.src + ", " + (g.date ? Utilities.formatDate(g.date, tz, "M/d") : "?") + ", " + g.amount + ", " + (g.name || "no name") + ")";
  const out = [];
  typo.forEach(g => out.push("Possible typo of " + fmt(g)));
  same.forEach(g => out.push("Same amount, unmatched: " + fmt(g)));
  if (!out.length) out.push("No similar ref or same-amount transfer found");
  return out;
}

/** True if b is a with one character changed, one added/missing, or two neighbours swapped. */
function gcaOneOff_(a, b) {
  if (a === b) return false;
  const la = a.length, lb = b.length;
  if (Math.abs(la - lb) > 1) return false;
  if (la === lb) {
    const diffs = [];
    for (let i = 0; i < la; i++) {
      if (a.charAt(i) !== b.charAt(i)) { diffs.push(i); if (diffs.length > 2) return false; }
    }
    if (diffs.length === 1) return true;
    return diffs.length === 2 && diffs[1] === diffs[0] + 1 &&
           a.charAt(diffs[0]) === b.charAt(diffs[1]) && a.charAt(diffs[1]) === b.charAt(diffs[0]);
  }
  const s = la < lb ? a : b, l = la < lb ? b : a;
  for (let j = 0; j < l.length; j++) if (l.slice(0, j) + l.slice(j + 1) === s) return true;
  return false;
}

function gcaIso_(s) { const p = String(s).split("-"); return new Date(Number(p[0]), Number(p[1]) - 1, Number(p[2])); }
function gcaToDate_(v) {
  if (v instanceof Date) return isNaN(v.getTime()) ? null : v;
  const s = String(v).trim();
  if (!s || s.charAt(0) === "[" || s === "-") return null;
  const d = new Date(s);
  return isNaN(d.getTime()) ? null : d;
}
function gcaDay_(d) { return new Date(d.getFullYear(), d.getMonth(), d.getDate()); }


/**
 * Adds result.checks (same order as result.rows) for the Audit tab:
 * G-Cash rows -> { s: "FOUND" | "NOTFOUND" | "NOSHOT" | "SHORT", src, date, amount, name }, other rows -> null.
 *   NOSHOT   = Gcash-6 empty (no GCash screenshot)
 *   SHORT    = Gcash-6 has 6 characters or less (not looked up)
 *   FOUND    = Gcash-6 found in LavarPOSRaw: Gcash col G or Other Online Banking col B
 *   NOTFOUND = not found in either
 */
function gcaAttachChecks_(result, tz) {
  const cols = result.columns || [];
  const ti = cols.findIndex(c => c.key === "type");
  const gi = cols.findIndex(c => c.key === "gcash6");
  const ni = cols.findIndex(c => c.key === "name");
  result.checks = (result.rows || []).map(() => null);
  if (ti === -1 || gi === -1 || !result.rows || !result.rows.length) return;
  const exempt = gcaExemptMap_();
  const jv = gcaJoVerifyMap_();
  const ji = cols.findIndex(c => c.key === "jo");

  let idx = null, maxG = null, maxO = null;
  result.rows.forEach((r, i) => {
    if (!/g-?\s?cash/i.test(String(r[ti] || ""))) return;
    const v = ji !== -1 ? jv[auditJoKey_(r[ji])] : null;
    if (v && v.verified) { result.checks[i] = { s: "VERIFIED", note: v.note, by: v.by, at: v.at }; return; }
    if (v && v.exempt) { result.checks[i] = { s: "EXEMPT", reason: "this JO# only: " + (v.exemptInfo || "") }; return; }
    const ex = ni !== -1 ? exempt[gcaExemptKey_(r[ni])] : null;
    if (ex) { result.checks[i] = { s: "EXEMPT", reason: ex.reason }; return; }
    const ref = v && v.fixRef ? v.fixRef : String(r[gi] == null ? "" : r[gi]).trim();
    if (!ref) { result.checks[i] = { s: "NOSHOT" }; return; }
    if (ref.length <= 6) { result.checks[i] = { s: "SHORT" }; return; }
    if (!idx) {
      idx = {};
      const pos = SpreadsheetApp.openById(GCA_POSRAW_ID);
      maxG = gcaLoad_(pos.getSheetByName("Gcash"), 7, 1, 8, 10, "Gcash", idx);
      maxO = gcaLoad_(pos.getSheetByName("Other Online Banking"), 2, 1, 3, 4, "Other Online Banking", idx);
    }
    const hit = idx[gcaKey_(ref)];
    result.checks[i] = hit
      ? { s: "FOUND", fixRef: v && v.fixRef ? v.fixRef : "", src: hit.src, date: hit.date ? Utilities.formatDate(hit.date, tz, "M/d/yyyy") : "", amount: hit.amount, name: hit.name }
      : { s: "NOTFOUND", fixRef: v && v.fixRef ? v.fixRef : "" };
  });
  if (idx) {
    result.gcashReportUntil = maxG ? Utilities.formatDate(maxG, tz, "M/d/yyyy") : "";
    result.oobReportUntil = maxO ? Utilities.formatDate(maxO, tz, "M/d/yyyy") : "";
  }
}


// ============================================================
// GCASH AUDIT EXEMPTIONS: customers with a different billing process are skipped by the GCash audit.
// Stored in the Payments spreadsheet, sheet "GcashAuditExempt": Customer | Reason | Added By | Added At | Key
// ============================================================
const GCA_EXEMPT_SHEET = "GcashAuditExempt";

function gcaExemptSheet_() {
  const ss = SpreadsheetApp.openById("1Z5AYTJe6GH0V5zF2-l0E48Oy9dwDezuVv-KTPc8GdH8");
  let sh = ss.getSheetByName(GCA_EXEMPT_SHEET);
  if (!sh) {
    sh = ss.insertSheet(GCA_EXEMPT_SHEET);
    sh.getRange(1, 1, 1, 5).setValues([["Customer", "Reason", "Added By", "Added At", "Key"]]).setFontWeight("bold");
    sh.setFrozenRows(1);
  }
  return sh;
}

/** Same customer whatever the capitals or extra spaces. */
function gcaExemptKey_(name) { return String(name == null ? "" : name).trim().toLowerCase().replace(/\s+/g, " "); }

function gcaExemptMap_() {
  const sh = SpreadsheetApp.openById("1Z5AYTJe6GH0V5zF2-l0E48Oy9dwDezuVv-KTPc8GdH8").getSheetByName(GCA_EXEMPT_SHEET);
  const map = {};
  if (!sh || sh.getLastRow() < 2) return map;
  sh.getRange(2, 1, sh.getLastRow() - 1, 4).getValues().forEach(r => {
    const key = gcaExemptKey_(r[0]);
    if (key) map[key] = { name: String(r[0]).trim(), reason: String(r[1] || ""), by: String(r[2] || ""),
                          at: r[3] instanceof Date ? Utilities.formatDate(r[3], Session.getScriptTimeZone(), "M/d/yyyy") : String(r[3] || "") };
  });
  return map;
}

function gcaExemptList_() {
  const map = gcaExemptMap_();
  return Object.keys(map).map(k => Object.assign({ key: k }, map[k]));
}

function getGcashExemptions(token) {
  auditAssertAdmin_();
  gcaRequireSession_(token);
  return gcaExemptList_();
}

/** exempt = true adds/updates the customer, false removes them. Returns the new list. */
function setGcashExemption(name, exempt, reason, token) {
  auditAssertAdmin_();
  gcaRequireSession_(token);
  const key = gcaExemptKey_(name);
  if (!key) throw new Error("No customer name.");
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    const sh = gcaExemptSheet_();
    const last = sh.getLastRow();
    const names = last > 1 ? sh.getRange(2, 1, last - 1, 1).getValues() : [];
    const hits = [];
    names.forEach((r, i) => { if (gcaExemptKey_(r[0]) === key) hits.push(i + 2); });
    if (exempt) {
      const row = [String(name).trim(), String(reason || "Different billing process"), Session.getActiveUser().getEmail(), new Date(), key];
      if (hits.length) sh.getRange(hits[0], 1, 1, 5).setValues([row]);
      else sh.appendRow(row);
    } else {
      hits.reverse().forEach(r => sh.deleteRow(r));
    }
  } finally {
    lock.releaseLock();
  }
  return gcaExemptList_();
}


// ============================================================
// GCASH AUDIT PER-JO CHECK: after checking a JO's ref# against the GCash records by hand, the admin marks that JO# as
// verified (it leaves "Needs attention") and/or writes a note. One row per JO# in the Payments spreadsheet,
// sheet "GcashAuditJO": JO# | Verified | Note | Ref# | Updated By | Updated At | Key | History
// ============================================================
const GCA_JO_SHEET = "GcashAuditJO";

function gcaJoSheet_() {
  const ss = SpreadsheetApp.openById("1Z5AYTJe6GH0V5zF2-l0E48Oy9dwDezuVv-KTPc8GdH8");
  let sh = ss.getSheetByName(GCA_JO_SHEET);
  if (!sh) {
    sh = ss.insertSheet(GCA_JO_SHEET);
    sh.getRange(1, 1, 1, 9).setValues([["JO#", "Verified", "Note", "Ref#", "Updated By", "Updated At", "Key", "History", "Matched GCash Ref"]]).setFontWeight("bold");
    sh.setFrozenRows(1);
  }
  return sh;
}

function gcaJoVerifyMap_() {
  const sh = SpreadsheetApp.openById("1Z5AYTJe6GH0V5zF2-l0E48Oy9dwDezuVv-KTPc8GdH8").getSheetByName(GCA_JO_SHEET);
  const map = {};
  if (!sh || sh.getLastRow() < 2) return map;
  const tz = Session.getScriptTimeZone();
  sh.getRange(2, 1, sh.getLastRow() - 1, Math.max(7, Math.min(16, sh.getLastColumn()))).getValues().forEach(r => {
    const key = auditJoKey_(r[0]);
    if (!key) return;
    map[key] = { verified: r[1] === true || /^(true|yes|y|1)$/i.test(String(r[1]).trim()), note: String(r[2] || ""), ref: String(r[3] || ""),
                 matched: String(r[8] == null ? "" : r[8]).trim(),
                 flagged: r[9] === true || /^(true|yes|y|1)$/i.test(String(r[9] == null ? "" : r[9]).trim()),
                 flagBy: String(r[10] == null ? "" : r[10]),
                 fixRef: String(r[11] == null ? "" : r[11]).trim(),
                 fixInfo: String(r[12] == null ? "" : r[12]),
                 exempt: r[14] === true || /^(true|yes|y|1)$/i.test(String(r[14] == null ? "" : r[14]).trim()),
                 exemptInfo: String(r[15] == null ? "" : r[15]),
                 images: String(r[13] == null ? "" : r[13]).split(/[\s,]+/).filter(x => /^[\w-]{15,}$/.test(x)),
                 by: String(r[4] || ""), at: r[5] instanceof Date ? Utilities.formatDate(r[5], tz, "M/d/yyyy h:mm a") : String(r[5] || "") };
  });
  return map;
}

/**
 * Saves the manual check of one JO#: verified (true/false) and a note. Every change is also added to the History cell.
 * Returns the saved entry {verified, note, ref, by, at}.
 */
function setGcashJoCheck(jo, verified, note, ref, token, matchedRef) {
  auditAssertAdmin_();
  gcaRequireSession_(token);
  const key = auditJoKey_(jo);
  if (!key) throw new Error("No JO#.");
  const who = Session.getActiveUser().getEmail() || "unknown";
  const now = new Date();
  const tz = Session.getScriptTimeZone();
  const v = !!verified, n = String(note == null ? "" : note).trim().slice(0, 2000);
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    const sh = gcaJoSheet_();
    const last = sh.getLastRow();
    const keys = last > 1 ? sh.getRange(2, 1, last - 1, 1).getValues() : [];
    let rowNum = -1;
    for (let i = 0; i < keys.length; i++) if (auditJoKey_(keys[i][0]) === key) { rowNum = i + 2; break; }
    const line = "[" + Utilities.formatDate(now, tz, "M/d/yyyy h:mm a") + "] " + (v ? "Verified" : "Not verified") + (n ? " - " + n : "") + " (" + who + ")";
    const joText = "#" + key;
    if (sh.getRange(1, 9).getValue() === "") sh.getRange(1, 9).setValue("Matched GCash Ref").setFontWeight("bold");
    let matched = matchedRef == null ? null : String(matchedRef).trim();     // null = keep what is there
    if (rowNum === -1) {
      sh.appendRow([joText, v, n, String(ref || ""), who, now, key, line, matched || ""]);
    } else {
      const oldHist = String(sh.getRange(rowNum, 8).getValue() || "");
      if (matched === null) matched = String(sh.getRange(rowNum, 9).getValue() || "");
      if (!v) matched = "";                                                 // un-verifying frees the matched GCash line
      sh.getRange(rowNum, 1, 1, 9).setValues([[joText, v, n, String(ref || ""), who, now, key, (oldHist ? oldHist + "\n" : "") + line, matched]]);
      if (v) sh.getRange(rowNum, 10, 1, 2).setValues([[false, ""]]);         // verified -> no longer flagged as missing
    }
  } finally {
    lock.releaseLock();
  }
  return gcaJoVerifyMap_()[key];
}

/**
 * Corrects the GCash ref# of one JO# when the AI reading of the helper's upload got it wrong.
 * The Audit sheet (col I formula) and the Delivery tab are NOT changed: the corrected ref is kept in GcashAuditJO
 * col L and used for every lookup instead of col I. Col M keeps the original ref + who/when; History logs each change.
 * An empty newRef removes the correction (col I is used again).
 */
function setGcashJoRef(jo, newRef, origRef, token) {
  auditAssertAdmin_();
  gcaRequireSession_(token);
  const key = auditJoKey_(jo);
  if (!key) throw new Error("No JO#.");
  const ref = String(newRef == null ? "" : newRef).replace(/\s+/g, "").trim();
  if (ref && !/^[0-9A-Za-z-]{6,30}$/.test(ref)) throw new Error("A ref# should be 6 to 30 letters/digits.");
  const orig = String(origRef == null ? "" : origRef).trim();
  const who = Session.getActiveUser().getEmail() || "unknown";
  const now = new Date(), tz = Session.getScriptTimeZone();
  const stamp = Utilities.formatDate(now, tz, "M/d/yyyy h:mm a");
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    const sh = gcaJoSheet_();
    if (sh.getRange(1, 12).getValue() === "")
      sh.getRange(1, 9, 1, 5).setValues([["Matched GCash Ref", "Manual: NO ref# Found", "Flagged By / At", "Corrected Ref#", "Original Ref# / By / At"]]).setFontWeight("bold");
    const last = sh.getLastRow();
    const keys = last > 1 ? sh.getRange(2, 1, last - 1, 1).getValues() : [];
    let rowNum = -1;
    for (let i = 0; i < keys.length; i++) if (auditJoKey_(keys[i][0]) === key) { rowNum = i + 2; break; }
    const prevFix = rowNum === -1 ? "" : String(sh.getRange(rowNum, 12).getValue() || "").trim();
    const line = "[" + stamp + "] " + (ref ? "Ref# corrected: " + (prevFix || orig || "(empty)") + " -> " + ref : "Ref# correction removed (back to " + (orig || "col I") + ")") + " (" + who + ")";
    const info = ref ? "was " + (orig || "(empty)") + " · " + who + " " + stamp : "";
    if (rowNum === -1) {
      sh.appendRow(["#" + key, false, "", orig, who, now, key, line, "", false, "", ref, info]);
    } else {
      const oldHist = String(sh.getRange(rowNum, 8).getValue() || "");
      sh.getRange(rowNum, 8).setValue((oldHist ? oldHist + "\n" : "") + line);
      // keep the very first original value when the ref is corrected twice
      const keepInfo = ref && prevFix ? String(sh.getRange(rowNum, 13).getValue() || "").replace(/ · .*$/, "") + " · " + who + " " + stamp : info;
      sh.getRange(rowNum, 12, 1, 2).setValues([[ref, keepInfo]]);
      sh.getRange(rowNum, 5, 1, 2).setValues([[who, now]]);
    }
  } finally {
    lock.releaseLock();
  }

  return gcaJoVerifyMap_()[key];
}

/**
 * Pictures pasted into the JO# note (Ctrl+V). Saved as image files in a Drive folder owned by the script owner
 * ("Payments Portal - GCash Audit note pictures", kept private); their file IDs are listed in GcashAuditJO col N.
 * add: dataUrl = "data:image/png;base64,...". Returns the saved entry.
 */
function addGcashJoNoteImage(jo, dataUrl, token) {
  auditAssertAdmin_();
  gcaRequireSession_(token);
  const key = auditJoKey_(jo);
  if (!key) throw new Error("No JO#.");
  const m = String(dataUrl || "").match(/^data:(image\/(png|jpeg|jpg|gif|webp));base64,([A-Za-z0-9+\/=]+)$/);
  if (!m) throw new Error("That is not a picture.");
  if (m[3].length > 14000000) throw new Error("The picture is too big (over 10 MB).");
  const who = Session.getActiveUser().getEmail() || "unknown";
  const now = new Date(), tz = Session.getScriptTimeZone();
  const stamp = Utilities.formatDate(now, tz, "M/d/yyyy h:mm a");
  const blob = Utilities.newBlob(Utilities.base64Decode(m[3]), m[1], "JO" + key + " note " + Utilities.formatDate(now, tz, "yyyyMMdd-HHmmss") + "." + (m[2] === "jpeg" ? "jpg" : m[2]));
  const file = Drive.Files.create({ name: blob.getName(), parents: [gcaNoteFolderId_()], description: "Pasted into the GCash Audit note of JO #" + key + " by " + who }, blob, { fields: "id", supportsAllDrives: true });
  gcaJoNoteImagesEdit_(key, ids => ids.concat([file.id]), "[" + stamp + "] Picture added to note (" + who + ")", who, now);
  return gcaJoVerifyMap_()[key];
}

/** Takes a pasted picture off the JO# note (the file stays in the Drive folder). */
function removeGcashJoNoteImage(jo, fileId, token) {
  auditAssertAdmin_();
  gcaRequireSession_(token);
  const key = auditJoKey_(jo);
  const who = Session.getActiveUser().getEmail() || "unknown";
  const now = new Date();
  gcaJoNoteImagesEdit_(key, ids => ids.filter(x => x !== String(fileId)),
    "[" + Utilities.formatDate(now, Session.getScriptTimeZone(), "M/d/yyyy h:mm a") + "] Picture removed from note (" + who + ")", who, now);
  return gcaJoVerifyMap_()[key];
}

const GCA_NOTE_PARENT = "1-9G2nKSqj5MESro5xB9U9lU-0ClvIxAz";
/** Exempts ONE JO# from the GCash audit (not the whole customer). Saved in GcashAuditJO col O (on/off) and P (reason · who · when). */
function setGcashJoExempt(jo, on, reason, token) {
  auditAssertAdmin_();
  gcaRequireSession_(token);
  const key = auditJoKey_(jo);
  if (!key) throw new Error("No JO#.");
  const who = Session.getActiveUser().getEmail() || "unknown";
  const now = new Date(), tz = Session.getScriptTimeZone();
  const stamp = Utilities.formatDate(now, tz, "M/d/yyyy h:mm a");
  const why = String(reason == null ? "" : reason).trim().slice(0, 300);
  const info = on ? (why || "no reason given") + " · " + who + " " + stamp : "";
  const line = "[" + stamp + "] " + (on ? "JO# exempted from the GCash audit" + (why ? " - " + why : "") : "JO# exemption removed") + " (" + who + ")";
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    const sh = gcaJoSheet_();
    if (sh.getRange(1, 15).getValue() === "")
      sh.getRange(1, 9, 1, 8).setValues([["Matched GCash Ref", "Manual: NO ref# Found", "Flagged By / At", "Corrected Ref#", "Original Ref# / By / At", "Note Pictures", "Exempt this JO#", "Exempt Reason / By / At"]]).setFontWeight("bold");
    const last = sh.getLastRow();
    const keys = last > 1 ? sh.getRange(2, 1, last - 1, 1).getValues() : [];
    let rowNum = -1;
    for (let i = 0; i < keys.length; i++) if (auditJoKey_(keys[i][0]) === key) { rowNum = i + 2; break; }
    if (rowNum === -1) {
      sh.appendRow(["#" + key, false, "", "", who, now, key, line, "", false, "", "", "", "", !!on, info]);
    } else {
      const oldHist = String(sh.getRange(rowNum, 8).getValue() || "");
      sh.getRange(rowNum, 8).setValue((oldHist ? oldHist + "\n" : "") + line);
      sh.getRange(rowNum, 15, 1, 2).setValues([[!!on, info]]);
      sh.getRange(rowNum, 5, 1, 2).setValues([[who, now]]);
    }
  } finally {
    lock.releaseLock();
  }
  return gcaJoVerifyMap_()[key];
}

function gcaNoteFolderId_() {
  const props = PropertiesService.getScriptProperties();
  let id = props.getProperty("GCA_NOTE_FOLDER");
  if (id) { try { if (!Drive.Files.get(id, { fields: "trashed", supportsAllDrives: true }).trashed) return id; } catch (e) {} }
  id = Drive.Files.create({ name: "Payments Portal - GCash Audit note pictures", mimeType: "application/vnd.google-apps.folder",
                            parents: [GCA_NOTE_PARENT] }, null, { supportsAllDrives: true }).id;   // inside the folder Willmar picked
  props.setProperty("GCA_NOTE_FOLDER", id);
  return id;
}

function gcaJoNoteImagesEdit_(key, change, line, who, now) {
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    const sh = gcaJoSheet_();
    if (sh.getRange(1, 14).getValue() === "")
      sh.getRange(1, 9, 1, 6).setValues([["Matched GCash Ref", "Manual: NO ref# Found", "Flagged By / At", "Corrected Ref#", "Original Ref# / By / At", "Note Pictures"]]).setFontWeight("bold");
    const last = sh.getLastRow();
    const keys = last > 1 ? sh.getRange(2, 1, last - 1, 1).getValues() : [];
    let rowNum = -1;
    for (let i = 0; i < keys.length; i++) if (auditJoKey_(keys[i][0]) === key) { rowNum = i + 2; break; }
    if (rowNum === -1) {
      sh.appendRow(["#" + key, false, "", "", who, now, key, line, "", false, "", "", "", change([]).join(", ")]);
    } else {
      const ids = String(sh.getRange(rowNum, 14).getValue() || "").split(/[\s,]+/).filter(Boolean);
      const oldHist = String(sh.getRange(rowNum, 8).getValue() || "");
      sh.getRange(rowNum, 8).setValue((oldHist ? oldHist + "\n" : "") + line);
      sh.getRange(rowNum, 14).setValue(change(ids).join(", "));
    }
  } finally {
    lock.releaseLock();
  }
}

/**
 * Quick flag: "Ref# not found in Gcash Raw Report" (checked by hand and really missing). on = true sets it, false clears it.
 * Setting the flag also clears "Verified by hand". Saved in GcashAuditJO col J (flag) and K (who + when); History keeps every change.
 */
function setGcashJoFlag(jo, on, ref, token) {
  auditAssertAdmin_();
  gcaRequireSession_(token);
  const key = auditJoKey_(jo);
  if (!key) throw new Error("No JO#.");
  const who = Session.getActiveUser().getEmail() || "unknown";
  const now = new Date(), tz = Session.getScriptTimeZone();
  const stamp = Utilities.formatDate(now, tz, "M/d/yyyy h:mm a");
  const line = "[" + stamp + "] " + (on ? "Manual verification Done. NO ref# Found in Gcash Report" : "Flag removed") + " (" + who + ")";
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    const sh = gcaJoSheet_();
    if (sh.getRange(1, 10).getValue() === "") sh.getRange(1, 9, 1, 3).setValues([["Matched GCash Ref", "Manual: NO ref# Found", "Flagged By / At"]]).setFontWeight("bold");
    const last = sh.getLastRow();
    const keys = last > 1 ? sh.getRange(2, 1, last - 1, 1).getValues() : [];
    let rowNum = -1;
    for (let i = 0; i < keys.length; i++) if (auditJoKey_(keys[i][0]) === key) { rowNum = i + 2; break; }
    if (rowNum === -1) {
      sh.appendRow(["#" + key, false, "", String(ref || ""), who, now, key, line, "", !!on, on ? who + " " + stamp : ""]);
    } else {
      const oldHist = String(sh.getRange(rowNum, 8).getValue() || "");
      sh.getRange(rowNum, 8).setValue((oldHist ? oldHist + "\n" : "") + line);
      sh.getRange(rowNum, 10, 1, 2).setValues([[!!on, on ? who + " " + stamp : ""]]);
      if (on) sh.getRange(rowNum, 2).setValue(false);
      sh.getRange(rowNum, 5, 1, 2).setValues([[who, now]]);
    }
  } finally {
    lock.releaseLock();
  }
  return gcaJoVerifyMap_()[key];
}

/**
 * One-time (idempotent): adds a "6Digit" column to LavarPOSRaw > Other Online Banking, like the Gcash tab's col K:
 * =RIGHT(Ref#,6), so sheet formulas can look bank refs up by their last 6 digits. Skipped if a "6Digit" header exists.
 * Called by the auto-match before it starts (Willmar approved the column 2026-12-10).
 */
function gcashEnsureOobSixDigit(token) {
  auditAssertAdmin_();
  gcaRequireSession_(token);
  const sh = SpreadsheetApp.openById(GCA_POSRAW_ID).getSheetByName("Other Online Banking");
  if (!sh) return "no sheet";
  const lastCol = Math.max(sh.getLastColumn(), 8);
  const heads = sh.getRange(1, 1, 1, lastCol).getValues()[0].map(h => String(h).trim().toLowerCase());
  if (heads.indexOf("6digit") !== -1) return "exists";
  let col = -1;
  for (let c = 8; c <= lastCol + 1; c++) {                       // first completely empty column from H on
    if (String(sh.getRange(1, c).getValue()).trim() === "" && sh.getRange(2, c, Math.max(sh.getLastRow() - 1, 1), 1).getValues().every(r => String(r[0]).trim() === "")) { col = c; break; }
  }
  if (col === -1) return "no free column";
  sh.getRange(1, col).setValue("6Digit").setFontWeight("bold");
  sh.getRange(2, col).setFormula('=ARRAYFORMULA(IF(B2:B="","",RIGHT(B2:B,6)))');
  return "added in column " + col;
}

// One read of the sheets per script run (findGcashCandidates is called for many JOs by the auto-match)
var GCA_MEMO_ = null;
function gcaMemo_() {
  if (GCA_MEMO_) return GCA_MEMO_;
  const jvAll = gcaJoVerifyMap_();
  const auditRefs = [];
  const ash = SpreadsheetApp.openById(auditFileId_()).getSheetByName("Audit");
  if (ash && ash.getLastRow() > 1) {
    ash.getRange(2, 1, ash.getLastRow() - 1, 9).getValues().forEach(r => {
      const jk = auditJoKey_(r[1]);
      const fx = jvAll[jk];
      const k = gcaKey_(fx && fx.fixRef ? fx.fixRef : r[8]);
      if (k) auditRefs.push({ k: k, jo: jk, raw: String(r[1]) });
    });
  }
  const pos = SpreadsheetApp.openById(GCA_POSRAW_ID);
  const g = pos.getSheetByName("Gcash"), o = pos.getSheetByName("Other Online Banking");
  GCA_MEMO_ = {
    jv: jvAll, auditRefs: auditRefs, ptz: pos.getSpreadsheetTimeZone(),
    gcash: g && g.getLastRow() > 1 ? g.getRange(2, 1, g.getLastRow() - 1, 10).getValues() : [],
    oob: o && o.getLastRow() > 1 ? o.getRange(2, 1, o.getLastRow() - 1, 5).getValues() : []
  };
  return GCA_MEMO_;
}

/**
 * AUTO-MATCH (GCash Audit tab, "Auto-match Not Found"). Called by the page a few JOs at a time.
 * items: [{ jo, amount, paidTs, customer, mediaIds, ref }]. For each JO runs the same search as "Find match" (screenshot reading
 * included) and sorts it:
 *   SURE   = one unused line, and either its ref# is in the screenshot or date, account ending, bank AND amount all match
 *   REVIEW = a closest line exists but not every check passes (or two lines look alike)
 *   NONE   = no unused line with that amount near the date paid
 * Nothing is saved here.
 */
function gcashAutoMatchChunk(items, token) {
  auditAssertAdmin_();
  gcaRequireSession_(token);
  GCA_MEMO_ = null;
  const out = [];
  (items || []).slice(0, 4).forEach(it => {
    try {
      const res = findGcashCandidates(it.jo, it.amount, it.paidTs, 10, "", token, it.mediaIds || [], it.customer, it.amount, it.ref || "");
      const pick = res.best >= 0 ? res.list[res.best] : (res.closest >= 0 ? res.list[res.closest] : null);
      let cat = "NONE";
      if (pick) {
        // primary rule (Willmar 2026-12-11): account ending + date + amount read from the screenshot all match one line (bank, when
// the screenshot names it, must not disagree). A matching ref# is a supporting signal and also counts when the amount agrees.
        const c = pick.chk;
        const byDetails = c.date === true && c.ending === true && c.amount === true && c.bank !== false;
        const sure = res.best >= 0 && !pick.typo && (byDetails || (pick.refHit && c.amount !== false));
        cat = sure ? "SURE" : "REVIEW";
      }
      const why = [];
      if (pick) {
        ["date", "ending", "bank", "amount"].forEach(x => why.push((pick.chk[x] === true ? "\u2714 " : (pick.chk[x] === false ? "\u2718 " : "? ")) + x));
        if (pick.refHit) why.unshift("ref# is in the screenshot");
      }
      out.push({ jo: it.jo, cat: cat, ocrUsed: res.ocrUsed, tie: res.tie || 0,
                 pick: pick ? { src: pick.src, row: pick.row, ref: pick.ref, date: pick.date, amount: pick.amount, who: pick.who, bank: pick.bank, acct: pick.acct, why: why.join(", ") } : null });
    } catch (e) {
      out.push({ jo: it.jo, cat: "ERROR", error: String(e && e.message || e).slice(0, 200) });
    }
  });
  return out;
}

/**
 * Saves auto-matches (or undoes them). items: [{ jo, ref (matched GCash ref), origRef, note }]; undo = true un-verifies.
 * Same effect as pressing "This is it" in Find match, but the note starts with "Auto-matched" so they can be told apart.
 * Returns [{ jo, jv }] with the saved entries.
 */
function gcashAutoAccept(items, undo, token) {
  auditAssertAdmin_();
  gcaRequireSession_(token);
  const out = [];
  (items || []).slice(0, 12).forEach(it => {
    const saved = undo
      ? setGcashJoCheck(it.jo, false, it.note || "", it.origRef || "", token, "")
      : setGcashJoCheck(it.jo, true, it.note || "", it.origRef || "", token, it.ref);
    out.push({ jo: it.jo, jv: saved });
  });
  return out;
}


/**
 * "Find match" for one JO# whose ref# is not in the Gcash report (e.g. a BPI confirmation no.).
 * Lists GCash report lines with the SAME AMOUNT, from `daysBack` days before the date paid to 1 day after, from
 * LavarPOSRaw Gcash (A date, D source number, G ref, H amount, J name) and Other Online Banking (A date, B ref, C amount,
 * D bank, E account ending). Optional last4 keeps only lines whose account ending / source number ends with it.
 * Each line says whether it is already claimed (it is the ref# of another Audit row, or matched to another JO# by hand).
 */
// ---------- screenshot reading (Google Drive's free OCR) ----------

// Copies the photo into a temporary Google Doc (Drive turns the picture into text), reads the text, deletes the copy.
// Results are cached for 6 hours per photo.
function gcaOcrImage_(fileId) {
  const ck = "ocr_v1_" + fileId;
  const cache = CacheService.getScriptCache();
  const hit = cache.get(ck);
  if (hit != null) return hit;
  let text = "";
  const tmp = Drive.Files.copy({ name: "tmp OCR " + fileId, mimeType: "application/vnd.google-apps.document" }, fileId, { ocrLanguage: "en", fields: "id" });
  try {
    text = DocumentApp.openById(tmp.id).getBody().getText();
  } finally {
    try { Drive.Files.remove(tmp.id); } catch (e) { try { DriveApp.getFileById(tmp.id).setTrashed(true); } catch (e2) {} }
  }
  text = String(text || "").slice(0, 20000);
  try { cache.put(ck, text, 21600); } catch (e) {}
  return text;
}

// Pulls what we can match on out of the screenshot text
function gcaParseOcr_(text, tz) {
  const t = String(text || "");
  const out = { amounts: [], refs: [], endings: [], dates: [] };
  // amounts: "PHP 540.00", "P540.00", "₱540"
  (t.match(/(?:PHP|₱|\bP)\s?[0-9]{1,3}(?:,[0-9]{3})*(?:\.[0-9]{2})?/gi) || []).forEach(a => {
    const n = Number(a.replace(/[^0-9.]/g, "")); if (n && out.amounts.indexOf(n) === -1) out.amounts.push(n);
  });
  // account endings: "xxxxxx9938", "****9938", "ending in 9938"
  const er = /(?:[x*•·]{2,}\s?|ending(?: in)?\s)([0-9]{3,4})\b/gi; let m;
  while ((m = er.exec(t))) if (out.endings.indexOf(m[1]) === -1 && !/^0?353$/.test(m[1])) out.endings.push(m[1]);   // 0353 = the shop's own GCash (0966 005 0353)
  // reference-like numbers (6+ digits, spaces inside allowed: "0047 728 097196")
  (t.match(/\b[0-9][0-9 ]{4,22}[0-9]\b/g) || []).forEach(x => {
    const d = x.replace(/ /g, "");
    if (/ /.test(x) && d.length < 10) return;                     // "31 2026", "2026 10" are dates/times, not refs
    if (d.length >= 6 && d.length <= 20 && !/^09\d{9}$/.test(d) && !/^63\d{10}$/.test(d) && out.refs.indexOf(d) === -1) out.refs.push(d);
  });
  // dates: "Oct 31 2026", "Oct 31, 2026", "31 Oct 2026", "10/31/2026", "2026-10-31"
  const mon = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };
  const add = (y, mo, d) => { if (y < 100) y += 2000; const dt = new Date(y, mo, d); if (dt.getMonth() === mo && y > 2020 && y < 2100) { const k = Utilities.formatDate(dt, tz, "yyyy-MM-dd"); if (out.dates.indexOf(k) === -1) out.dates.push(k); } };
  const dr1 = /\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+(\d{1,2}),?\s+(\d{4})/gi;
  while ((m = dr1.exec(t))) add(+m[3], mon[m[1].toLowerCase()], +m[2]);
  const dr2 = /\b(\d{1,2})\s+(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?,?\s+(\d{4})/gi;
  while ((m = dr2.exec(t))) add(+m[3], mon[m[2].toLowerCase()], +m[1]);
  const dr3 = /\b(\d{1,2})\/(\d{1,2})\/(\d{2,4})\b/g;
  while ((m = dr3.exec(t))) add(+m[3], +m[1] - 1, +m[2]);
  const dr4 = /\b(20\d{2})-(\d{2})-(\d{2})\b/g;
  while ((m = dr4.exec(t))) add(+m[1], +m[2] - 1, +m[3]);
  out.refs = out.refs.filter(r => !out.dates.some(d => d.replace(/-/g, "") === r)).slice(0, 15);
  // bank named in the screenshot -> the short name used in Other Online Banking col D
  const banks = [[/gotyme/i, "GoTy"], [/\bbpi\b|vybe/i, "BPI"], [/\bbdo\b/i, "BDO"], [/seabank|sea bank/i, "Seab"], [/union\s?bank/i, "Union"],
                 [/\bmaya\b|paymaya/i, "PayM"], [/metrobank/i, "Metro"], [/landbank/i, "Land"], [/\brcbc\b/i, "RCBC"], [/\bpnb\b/i, "PNB"],
                 [/security bank/i, "Security"], [/\bcimb\b/i, "CIMB"], [/\bing\b/i, "ING"], [/china ?bank/i, "China"], [/east ?west/i, "East"]];
  out.banks = banks.filter(b => b[0].test(t)).map(b => b[1]);
  out.kind = /instapay|pesonet|transfer from|bank/i.test(t) && out.banks.length ? "bank" : (/express send|sent via gcash|gcash ref/i.test(t) ? "gcash" : "");
  return out;
}

// Account endings match when the shorter one is the end of the longer one, ignoring leading zeros the sheet drops
// ("279" in the sheet = "0279" on the screenshot). Needs at least 3 digits.
function gcaEndMatch_(acc, e) {
  let a = String(acc || "").replace(/\D/g, ""), b = String(e || "").replace(/\D/g, "");
  if (!a || !b) return false;
  const n = Math.min(a.length, b.length, 4);
  a = a.slice(-n); b = b.slice(-n);
  if (a === b) return n >= 3;
  const za = a.replace(/^0+/, ""), zb = b.replace(/^0+/, "");
  return za.length >= 3 && za === zb;
}

function findGcashCandidates(jo, amount, paidTs, daysBack, last4, token, mediaIds, customer, joAmount, ownRef) {
  auditAssertAdmin_();
  gcaRequireSession_(token);
  const tz = Session.getScriptTimeZone();
  const amt = Number(String(amount).replace(/[^0-9.\-]/g, ""));
  if (!amt) throw new Error("This JO has no amount.");
  const back = Math.min(Math.max(parseInt(daysBack, 10) || 10, 1), 60);
  const paid = gcaDay_(new Date(Number(paidTs)));
  const from = new Date(paid.getTime() - back * 86400000), to = new Date(paid.getTime() + 2 * 86400000 - 1);
  const tail = String(last4 || "").replace(/\D/g, "");
  const myKey = auditJoKey_(jo);

  // refs already used: the ref# (col I) of every Audit row + lines matched by hand to another JO#
  // (read once per run: the auto-match calls this for many JOs in one run)
  const claimed = {};
  const memo = gcaMemo_();
  memo.auditRefs.forEach(a => { if (a.jo !== myKey) claimed[a.k] = "ref# of Audit JO " + a.raw; });
  const jv = memo.jv;
  Object.keys(jv).forEach(k => { const m = gcaKey_(jv[k].matched); if (m && k !== myKey && jv[k].verified) claimed[m] = "matched by hand to JO #" + k; });

  // Screenshot reading: text of the JO's photos -> amounts, ref numbers, account endings, dates
  let ocr = null;
  const ids = (mediaIds || []).map(String).filter(x => /^[\w-]{15,}$/.test(x)).slice(0, 4);
  if (ids.length) {
    let text = "", errs = [];
    ids.forEach(id => { try { text += "\n" + gcaOcrImage_(id); } catch (e) {
      const msg = String(e && e.message || e);
      errs.push(/permission|authoriz/i.test(msg)
        ? "needs a one-time approval: open the script editor, pick authorizeScreenshotReading at the top, press Run and allow access"
        : msg.slice(0, 200));
    } });
    ocr = gcaParseOcr_(text, tz);
    ocr.photos = ids.length; ocr.errors = errs; ocr.sample = text.replace(/\s+/g, " ").trim().slice(0, 400);
  }
  const ocrRefKeys = ocr ? ocr.refs.map(gcaKey_) : [];
  // the ref# on file (col I, usually the AI's reading of the last 6 digits): matches a line that ENDS with it
  // (Gcash col K and bank refs are matched by their last 6 digits); one wrong digit is flagged as a typo
  const ownKey = gcaKey_(ownRef || "");
  const ownDigits = /^\d{6,}$/.test(ownKey) ? ownKey : "";
  const ocrDays = ocr ? ocr.dates : [];
  const ocrEnd = ocr ? ocr.endings : [];
  // amounts to look for: the one in the box (JO amount by default) + any amount read from the screenshot
  const ocrAmts = ocr ? ocr.amounts.filter(x => x > 0 && x < 1000000) : [];
  const amts = [amt].concat(ocrAmts.filter(x => x !== amt));
  const joAmt = Number(String(joAmount == null ? amount : joAmount).replace(/[^0-9.\-]/g, "")) || amt;

  const ptz = memo.ptz || tz;                                         // show dates the way the sheet shows them
  const out = [];
  const take = (src, d, ref, a, who, acct, bank, rowNum) => {
    if (!d) return;
    const k = gcaKey_(ref);
    const ownHit = !!(k && ownDigits && k.length >= 6 && (k === ownDigits || k.endsWith(ownDigits)));
    const typoHit = !ownHit && !!(k && ownKey.length >= 6 && k.length >= 6 && (gcaOneOff_(k, ownKey) || (ownDigits.length === 6 && k.length > 6 && gcaOneOff_(k.slice(-6), ownDigits))));
    const refHit = ownHit || typoHit || (k && k.length >= 6 && ocrRefKeys.some(x => x === k || (x.length >= 8 && (k.endsWith(x) || x.endsWith(k)))));
    const inWindow = d >= from && d <= to;
    const lineAmt = Number(String(a).replace(/,/g, ""));
    const amtOk = amts.indexOf(lineAmt) !== -1;
    const dayKey = Utilities.formatDate(d, tz, "yyyy-MM-dd");
    const ocrDayHit = ocrDays.indexOf(dayKey) !== -1;
    if (!refHit && !(amtOk && (inWindow || ocrDayHit))) return;
    const acc = String(acct == null ? "" : acct).replace(/\D/g, "");
    if (tail && !refHit && !(acc && gcaEndMatch_(acc, tail))) return;
    let score = 0; const why = [];
    if (refHit) { score += 100; why.push(ownHit ? "ref# on file matches this line" : (typoHit ? "ref# on file is one digit off this line" : "ref# is in the screenshot")); }
    if (amtOk) { score += 10; }
    if (amtOk && lineAmt !== joAmt) why.push("amount differs from the JO (" + joAmt + ")");
    if (acc && ocrEnd.some(e => gcaEndMatch_(acc, e))) { score += 40; why.push("account ending matches the screenshot"); }
    if (tail && acc && gcaEndMatch_(acc, tail)) { score += 40; why.push("account ending " + tail + " matches"); }
    const nm = gcaExemptKey_(who), cu = gcaExemptKey_(customer);
    if (nm && cu && nm.length >= 3 && (cu.indexOf(nm) !== -1 || nm.indexOf(cu.split(" ")[0]) !== -1)) { score += 30; why.push("sender name looks like the customer"); }
    const dd = Math.round((paid.getTime() - gcaDay_(d).getTime()) / 86400000);
    if (dd === 0) { score += 15; why.push("same day as date paid"); }
    else if (dd === 1 || dd === -1) { score += 8; why.push(dd === 1 ? "1 day before date paid" : "1 day after date paid"); }
    else if (dd > 1 && dd <= 3) { score += 4; }
    if (dd < 0) score -= 3;                                           // paid after the JO's date paid is less likely
    if (ocrDayHit) { score += 30; why.push("same date as the screenshot"); }
    if (ocr && ocr.banks && ocr.banks.length && bank) {
      const b = String(bank).toLowerCase();
      if (ocr.banks.some(x => b.indexOf(x.toLowerCase()) === 0)) { score += 25; why.push("bank matches the screenshot (" + bank + ")"); }
      else score -= 10;
    }
    if (ocr && ocr.kind) {
      if ((ocr.kind === "bank") === (src === "Other Online Banking")) score += 10;
      else score -= 10;
    }
    if (!ocrDayHit && ocrDays.some(x => Math.abs(gcaIso_(x).getTime() - gcaDay_(d).getTime()) <= 86400000)) { score += 10; why.push("1 day from the screenshot date"); }
    // Willmar's rule: date, account ending, bank and amount must all match the screenshot.
    // Each check is true / false, or null when the screenshot doesn't show it.
    const b0 = String(bank || "").toLowerCase();
    const chk = {
      amount: ocrAmts.length ? ocrAmts.indexOf(lineAmt) !== -1 : amtOk,
      date: ocrDays.length ? ocrDayHit : null,
      ending: ocrEnd.length ? !!(acc && ocrEnd.some(e => gcaEndMatch_(acc, e))) : (tail ? !!(acc && gcaEndMatch_(acc, tail)) : null),
      bank: ocr && ocr.banks && ocr.banks.length ? (src === "Other Online Banking" && ocr.banks.some(x => b0.indexOf(x.toLowerCase()) === 0))
          : (ocr && ocr.kind === "gcash" ? src === "Gcash" : null)
    };
    const keys = ["date", "ending", "bank", "amount"];
    const known = keys.filter(x => chk[x] !== null).length, hits = keys.filter(x => chk[x] === true).length;
    // these report dates carry no real time of day (imported dates show as 3-4 PM), so only the date is shown
    out.push({ src: src, row: rowNum, ref: String(ref), date: Utilities.formatDate(d, ptz, "M/d/yyyy"), ts: d.getTime(), amount: a,
               who: String(who || ""), bank: String(bank || ""), acct: acc, claimed: claimed[k] || "", score: score, why: why, chk: chk, hits: hits, known: known, refHit: !!refHit, typo: !!typoHit,
               daysBefore: Math.round((paid.getTime() - gcaDay_(d).getTime()) / 86400000) });
  };
  memo.gcash.forEach((r, i) => take("Gcash", gcaToDate_(r[0]), r[6], r[7], r[9] || r[3], r[3], "", i + 2));
  memo.oob.forEach((r, i) => take("Other Online Banking", gcaToDate_(r[0]), r[1], r[2], "", r[4], r[3], i + 2));
  out.sort((a, b) => (a.claimed ? 1 : 0) - (b.claimed ? 1 : 0) || (b.refHit ? 1 : 0) - (a.refHit ? 1 : 0) || b.hits - a.hits || b.score - a.score || Math.abs(a.daysBefore) - Math.abs(b.daysBefore) || b.ts - a.ts);
  // Best match: ref# found in the screenshot, or every check the screenshot allows passes (at least amount, ending and bank),
  // and no other unused line passes as many.
  const full = c => c.refHit || (c.known >= 3 && c.hits === c.known);
  const best = out.length && !out[0].claimed && full(out[0]) &&
    (out.length < 2 || out[1].claimed || out[0].refHit && !out[1].refHit || !full(out[1]) || out[1].hits < out[0].hits) ? 0 : -1;
  // no clear winner: still point at the closest unused line, and say how sure it is
  let closest = -1, tie = 0;
  if (best === -1 && out.length && !out[0].claimed) {
    closest = 0;
    tie = out.filter(c => !c.claimed && c.hits === out[0].hits && c.score === out[0].score && Math.abs(c.daysBefore) === Math.abs(out[0].daysBefore)).length;
  }
  const ocrUsed = !!(ocr && (ocr.endings.length || ocr.refs.length || ocr.dates.length || (ocr.banks && ocr.banks.length)));
  return { ocr: ocr, ocrUsed: ocrUsed, best: best, closest: closest, tie: tie, from: Utilities.formatDate(from, tz, "M/d/yyyy"), to: Utilities.formatDate(paid, tz, "M/d/yyyy"), daysBack: back, last4: tail,
           amount: amt, amounts: amts, joAmount: joAmt, list: out.slice(0, 60), total: out.length };
}


// ============================================================
// GCASH AUDIT PIN LOCK
// The GCash Audit tab is empty until the PIN is entered. A correct PIN starts a session (2 hours, or until "Lock").
// Every GCash Audit server function checks the session. PIN hash + salt live in Script Properties.
// 5 wrong PINs in a row -> locked for 15 minutes.
// ============================================================
const GCA_SESSION_SECS = 2 * 60 * 60;

function gcaHash_(pin, salt) {
  const bytes = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, String(salt) + ":" + String(pin), Utilities.Charset.UTF_8);
  return bytes.map(b => ((b & 0xff) + 0x100).toString(16).slice(1)).join("");
}

function gcaRequireSession_(token) {
  const ok = token && CacheService.getScriptCache().get("gca_sess_" + token);
  if (!ok) throw new Error("LOCKED");
  CacheService.getScriptCache().put("gca_sess_" + token, "1", GCA_SESSION_SECS);   // keep the session alive while in use
}

function gcaPinStatus() {
  auditAssertAdmin_();
  return { hasPin: !!PropertiesService.getScriptProperties().getProperty("GCA_PIN_HASH") };
}

/** First time: sets the PIN. Later: changing it needs an open session. */
function gcaSetPin(newPin, token) {
  auditAssertAdmin_();
  const props = PropertiesService.getScriptProperties();
  if (props.getProperty("GCA_PIN_HASH")) gcaRequireSession_(token);
  const pin = String(newPin || "").trim();
  if (!/^\d{4,8}$/.test(pin)) throw new Error("The PIN must be 4 to 8 digits.");
  const salt = Utilities.getUuid();
  props.setProperties({ GCA_PIN_SALT: salt, GCA_PIN_HASH: gcaHash_(pin, salt) });
  return gcaStartSession_();
}

function gcaUnlock(pin) {
  auditAssertAdmin_();
  const cache = CacheService.getScriptCache();
  const fails = Number(cache.get("gca_pin_fails") || 0);
  if (fails >= 5) throw new Error("Too many wrong PINs. Try again in 15 minutes.");
  const props = PropertiesService.getScriptProperties();
  const hash = props.getProperty("GCA_PIN_HASH");
  if (!hash) throw new Error("No PIN has been set yet.");
  if (gcaHash_(String(pin || "").trim(), props.getProperty("GCA_PIN_SALT")) !== hash) {
    cache.put("gca_pin_fails", String(fails + 1), 15 * 60);
    throw new Error("Wrong PIN." + (fails + 1 >= 5 ? " Locked for 15 minutes." : " " + (4 - fails) + " tries left."));
  }
  cache.remove("gca_pin_fails");
  return gcaStartSession_();
}

function gcaStartSession_() {
  const token = Utilities.getUuid();
  CacheService.getScriptCache().put("gca_sess_" + token, "1", GCA_SESSION_SECS);
  return token;
}

function gcaLock(token) {
  if (token) CacheService.getScriptCache().remove("gca_sess_" + token);
  return true;
}


/**
 * Run this from the Apps Script editor if the GCash Audit PIN is forgotten:
 * it removes the PIN and the wrong-try counter, and the tab will ask you to create a new PIN.
 */
function resetGcashAuditPin() {
  const props = PropertiesService.getScriptProperties();
  props.deleteProperty("GCA_PIN_HASH");
  props.deleteProperty("GCA_PIN_SALT");
  CacheService.getScriptCache().remove("gca_pin_fails");
  Logger.log("GCash Audit PIN removed. Open the GCash Audit tab to create a new one.");
}

// ============================================================
// SAVED PHOTO LOOK: brightness / contrast / sharpen / rotation saved per photo (Drive file ID) after the user confirms.
// The photo file itself is never changed; the viewer applies the saved look every time the photo is opened.
// LavarPaymentsFile tab "PhotoAdjust": File ID | Brightness % | Contrast % | Sharpen | Rotation | Saved By | Saved At
// ============================================================
const PHOTO_ADJ_SHEET = "PhotoAdjust";
function photoAdjSheet_() {
  const ss = SpreadsheetApp.openById("1Z5AYTJe6GH0V5zF2-l0E48Oy9dwDezuVv-KTPc8GdH8");
  let sh = ss.getSheetByName(PHOTO_ADJ_SHEET);
  if (!sh) {
    sh = ss.insertSheet(PHOTO_ADJ_SHEET);
    sh.getRange(1, 1, 1, 7).setValues([["File ID", "Brightness %", "Contrast %", "Sharpen", "Rotation", "Saved By", "Saved At"]]).setFontWeight("bold");
    sh.setFrozenRows(1);
  }
  return sh;
}
function photoAdjMap_() {
  const cache = CacheService.getScriptCache();
  const hit = cache.get("photoadj_v1");
  if (hit) { try { return JSON.parse(hit); } catch (e) {} }
  const sh = photoAdjSheet_(), map = {};
  if (sh.getLastRow() > 1) sh.getRange(2, 1, sh.getLastRow() - 1, 7).getValues().forEach(r => {
    const id = String(r[0] || "").trim();
    if (id) map[id] = { b: Number(r[1]) || 100, c: Number(r[2]) || 100, s: Number(r[3]) || 0, r: Number(r[4]) || 0, by: String(r[5] || "") };
  });
  try { cache.put("photoadj_v1", JSON.stringify(map), 21600); } catch (e) {}
  return map;
}
/** Saved looks for these Drive file IDs: {id: {b, c, s, r, by}} (only the ones that have one). */
function getPhotoAdjust(ids) {
  auditAssertAdmin_();
  const map = photoAdjMap_(), out = {};
  (ids || []).forEach(id => { if (map[id]) out[id] = map[id]; });
  return out;
}
/** Saves (or with clear=true removes) the look of one photo. Returns the saved entry or null. */
function savePhotoAdjust(id, b, c, s, rot, clear) {
  const who = auditAssertAdmin_();
  id = String(id || "").trim();
  if (!/^[\w-]{15,}$/.test(id)) throw new Error("This photo has no Drive file ID, so its look can't be saved.");
  const clamp = (v, lo, hi, d) => { v = Number(v); return isFinite(v) ? Math.min(hi, Math.max(lo, v)) : d; };
  const row = [id, clamp(b, 20, 400, 100), clamp(c, 20, 400, 100), clamp(s, 0, 5, 0), ((Math.round(clamp(rot, -720, 720, 0) / 90) * 90) % 360 + 360) % 360, who, new Date()];
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    const sh = photoAdjSheet_();
    const last = sh.getLastRow();
    const ids = last > 1 ? sh.getRange(2, 1, last - 1, 1).getValues() : [];
    let rowNum = -1;
    for (let i = 0; i < ids.length; i++) if (String(ids[i][0]).trim() === id) { rowNum = i + 2; break; }
    if (clear) { if (rowNum > 0) sh.deleteRow(rowNum); }
    else if (rowNum > 0) sh.getRange(rowNum, 1, 1, 7).setValues([row]);
    else sh.appendRow(row);
  } finally {
    lock.releaseLock();
  }
  CacheService.getScriptCache().remove("photoadj_v1");
  return clear ? null : { b: row[1], c: row[2], s: row[3], r: row[4], by: who };
}

// ============================================================
// PAYMENT INBOX REVIEW (admin only; uses the GCash Audit PIN session)
// The chat-style upload page (paymentinbox.html) is served by the LavarSite2Appscript web app. Uploads that need a decision
// (Needs review, Failed, or not confirmed in time) are listed here; Approve saves the payment, Reject tells the staff member.
// The shared secret sits in LavarPaymentsFile tab "InboxAdminKey" (created by inboxSetup() in LavarSite2Appscript).
// Run authorizePaymentInbox() once from the editor after the first push (it asks for the "connect to an external service" permission).
// ============================================================
const PAY_INBOX_URL_ = "https://script.google.com/macros/s/AKfycbz0JBUrLNAj5kExsCSnOcRGuuHTrMhJfjdCNsTUuOOnSRbUCq1F63dZ95u-S8eXyO-b/exec";

function authorizePaymentInbox() {
  UrlFetchApp.fetch(PAY_INBOX_URL_, { method: "post", payload: { action: "inboxPing" }, muteHttpExceptions: true });
  Logger.log("Payment Inbox calls are authorized.");
}

function inboxAdminSecret_() {
  const sh = SpreadsheetApp.openById("1Z5AYTJe6GH0V5zF2-l0E48Oy9dwDezuVv-KTPc8GdH8").getSheetByName("InboxAdminKey");
  const k = sh ? String(sh.getRange("A2").getValue() || "").trim() : "";
  if (!k) throw new Error("The Payment Inbox is not set up yet. Run inboxSetup() in the LavarSite2Appscript project first.");
  return k;
}

function inboxCall_(fields) {
  fields.adminKey = inboxAdminSecret_();
  const res = UrlFetchApp.fetch(PAY_INBOX_URL_, { method: "post", payload: fields, muteHttpExceptions: true, followRedirects: true });
  let data;
  try { data = JSON.parse(res.getContentText()); } catch (e) { throw new Error("The Payment Inbox did not answer (" + res.getResponseCode() + ")."); }
  if (data.result !== "success") throw new Error(data.error || "The Payment Inbox refused the request.");
  return data;
}

function inboxReviewList(sessionId) {
  auditAssertAdmin_();
  gcaRequireSession_(sessionId);
  return inboxCall_({ action: "inboxAdminList" }).items;
}

function inboxReviewDecide(sessionId, uploadId, decision, note, ref, amount) {
  auditAssertAdmin_();
  gcaRequireSession_(sessionId);
  return inboxCall_({ action: "inboxAdminDecision", uploadId: uploadId, decision: decision, note: note || "", ref: ref || "", amount: amount || "", reviewer: "Sir Will" }).status;
}

/** One inbox picture as a data URL (only IDs that are in the review list). */
function inboxReviewPicture(sessionId, fileId) {
  auditAssertAdmin_();
  gcaRequireSession_(sessionId);
  const ids = {};
  inboxCall_({ action: "inboxAdminList" }).items.forEach(it => (it.pictureIds || []).forEach(id => { ids[id] = true; }));
  if (!ids[fileId]) throw new Error("Not a review picture.");
  const blob = DriveApp.getFileById(fileId).getBlob();
  return { mime: blob.getContentType(), data: Utilities.base64Encode(blob.getBytes()) };
}
