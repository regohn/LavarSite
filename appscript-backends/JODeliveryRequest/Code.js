/**
 * ADMIN / MAINTENANCE — fills missing formulas in a Delivery column.
 *
 * For every row in "Delivery" where the given column has NO formula, copies
 * that column's row-2 formula down into it — relative references shift
 * automatically, same as a normal drag-fill/copy-paste in the Sheets UI.
 * Any row that already has a formula there (even a different one — e.g.
 * someone's manual override) is left completely untouched.
 *
 * Returns the number of rows that were fixed (0 if nothing needed fixing).
 * Also runs AUTOMATICALLY every time the Reconcile modal loads — see
 * ensureFormulasFilled_() and getRefReconciliationSummary() below.
 */
function backfillMissingFormulaInColumn(columnLetter, columnLabel) {
  var DELIVERY_SHEET_ID = "1j6_dUObTmC479ol5FNQ-JjozhBVbQXM6ZMM5Vf96MO8";
  var DELIVERY_SHEET_NAME = "Delivery";

  var ss = SpreadsheetApp.openById(DELIVERY_SHEET_ID);
  var sheet = ss.getSheetByName(DELIVERY_SHEET_NAME);
  var lastRow = sheet.getLastRow(); // anchored on Col A (JOR), which is always populated

  if (lastRow < 2) {
    Logger.log("Sheet has no data rows.");
    return 0;
  }

  // Read formulas via the Advanced API (fast — avoids looping getFormula()
  // per cell). IMPORTANT: the API trims TRAILING BLANK rows from its
  // response, even with an explicit end row — so a long stretch of blank
  // cells near the end of the sheet (exactly what we're fixing) can make
  // `values` come back much shorter than the real row count. Don't trust
  // values.length as "how many rows exist" — use lastRow (from Col A) for
  // that instead, and treat any row past the end of `values` as blank/no
  // formula, same as a row that came back explicitly empty.
  var resp = Sheets.Spreadsheets.Values.get(
    DELIVERY_SHEET_ID, DELIVERY_SHEET_NAME + "!" + columnLetter + "2:" + columnLetter + lastRow,
    { valueRenderOption: "FORMULA" }
  );
  var values = resp.values || [];

  var sourceFormula = (values.length > 0 && values[0][0]) ? String(values[0][0]) : "";
  if (!sourceFormula || sourceFormula.charAt(0) !== "=") {
    Logger.log(columnLetter + "2 (" + columnLabel + ") has no formula to propagate from. Aborting — nothing changed.");
    return 0;
  }

  var rowsToFix = [];
  for (var rowNum = 3; rowNum <= lastRow; rowNum++) {
    var idx = rowNum - 2; // col2 -> values[0], col3 -> values[1], ...
    var cell = (idx < values.length && values[idx]) ? values[idx][0] : undefined;
    var hasFormula = cell !== undefined && cell !== null && String(cell).charAt(0) === "=";
    if (!hasFormula) rowsToFix.push(rowNum);
  }

  Logger.log(rowsToFix.length + " row(s) missing a formula in Column " + columnLetter + " (" + columnLabel + ") out of " + (lastRow - 1) + " data rows.");
  if (rowsToFix.length === 0) return 0;

  // Group consecutive row numbers into ranges so each contiguous block is
  // fixed with a single copyTo() call instead of one call per row — matters
  // a lot when thousands of rows are missing the formula.
  var ranges = [];
  var rangeStart = rowsToFix[0];
  var prevRow = rowsToFix[0];
  for (var k = 1; k <= rowsToFix.length; k++) {
    var curRow = rowsToFix[k];
    if (curRow !== prevRow + 1) {
      ranges.push([rangeStart, prevRow]);
      rangeStart = curRow;
    }
    prevRow = curRow;
  }

  var sourceCell = sheet.getRange(columnLetter + "2");
  ranges.forEach(function(r) {
    var target = (r[0] === r[1])
      ? sheet.getRange(columnLetter + r[0])
      : sheet.getRange(columnLetter + r[0] + ":" + columnLetter + r[1]);
    sourceCell.copyTo(target);
  });

  Logger.log("Backfilled " + columnLabel + " formula into " + rowsToFix.length + " row(s) across " + ranges.length + " range(s). First few rows: " + rowsToFix.slice(0, 25).join(", "));
  return rowsToFix.length;
}

/** Backfills Column R ("POS Amount") — run manually, or via the menu below. */
function backfillMissingAmountFormulas() {
  backfillMissingFormulaInColumn("R", "POS Amount");
}

/** Backfills Column Q ("Created Date") — run manually, or via the menu below. */
function backfillMissingCreatedDateFormulas() {
  backfillMissingFormulaInColumn("Q", "Created Date");
}

/** Runs all backfills in one go (Q, R and S). */
function backfillAllMissingFormulas() {
  backfillMissingFormulaInColumn("Q", "Created Date");
  backfillMissingFormulaInColumn("R", "POS Amount");
  backfillMissingFormulaInColumn("S", "POS Name");
}

/**
 * Called automatically at the start of every Reconcile modal load.
 *
 * Fills any Delivery row that is missing its Q / R / S formula (fill-blanks-
 * only — never overwrites an existing formula or manual override), and if
 * anything was actually fixed, waits briefly for 'Helper Formulas' to
 * recalculate and clears the cached results so THIS load already includes
 * the repaired rows.
 *
 * Why this exists: the 'Helper Formulas' grouping drops any row whose
 * Created Date (Col Q) is blank, which made that JO's GCash ref silently
 * disappear from the Reconcile list.
 *
 * Never throws — a failure here must not stop the modal from loading.
 */
function ensureFormulasFilled_() {
  var lock = LockService.getScriptLock();
  try {
    lock.waitLock(5000);
  } catch (eLock) {
    return 0; // someone else is writing — skip this time, next open will catch it
  }

  try {
    var fixed = 0;
    fixed += backfillMissingFormulaInColumn("Q", "Created Date");
    fixed += backfillMissingFormulaInColumn("R", "POS Amount");
    fixed += backfillMissingFormulaInColumn("S", "POS Name");

    if (fixed > 0) {
      SpreadsheetApp.flush();
      Utilities.sleep(2500);       // give 'Helper Formulas' a moment to recalculate
      invalidateJOIndexCache();    // drop stale cached results
    }
    return fixed;
  } catch (err) {
    Logger.log("ensureFormulasFilled_ failed: " + err.message);
    return 0;
  } finally {
    lock.releaseLock();
  }
}

/**
 * ADMIN / TESTING — run manually (editor Run button or the menu below) to
 * force-clear both reconciliation caches instantly, instead of waiting out
 * JO_INDEX_CACHE_TTL_SECONDS. Only needed after a DIRECT edit to Column N in
 * the sheet itself — writes made through the app (Confirm Selection in
 * either modal) already call invalidateJOIndexCache() automatically, so
 * this is purely a convenience for manual testing/corrections.
 */
function forceClearReconciliationCaches() {
  invalidateJOIndexCache();
  Logger.log("Both reconciliation caches cleared manually.");
}

/**
 * Fires automatically on every manual edit to this spreadsheet (a "simple
 * trigger" — no setup needed IF this script is container-bound to the
 * spreadsheet; if it's a standalone script instead, it needs an installable
 * trigger set up manually via Triggers in the Apps Script editor).
 *
 * Only reacts to edits on "Delivery" or "Helper Formulas" — a direct edit
 * to Column N (or anything else relevant) immediately invalidates both
 * reconciliation caches, so the VERY NEXT search anyone does reflects the
 * change.
 *
 * Writes made THROUGH the app (handleGcashAssociation) already invalidate
 * the cache directly and don't depend on this trigger at all — this is
 * specifically for edits made by a person typing into the sheet itself.
 */
function onEdit(e) {
  try {
    if (!e || !e.range) return;
    var sheetName = e.range.getSheet().getName();
    if (sheetName === "Delivery" || sheetName === "Helper Formulas") {
      invalidateJOIndexCache();
    }
  } catch (err) {
    // Simple triggers should never throw back at the person editing the
    // sheet — fail silently rather than interrupting their edit.
  }
}

/**
 * Creates a custom menu in the Google Sheet when opened.
 */
function onOpen() {
  try {
    var ui = SpreadsheetApp.getUi();
    ui.createMenu('Data Extractor')
      .addItem('Process Folder File', 'processSingleFileFromFolder')
      .addItem('Backfill Missing Formulas (Col Q + R + S)', 'backfillAllMissingFormulas')
      .addItem('Force-Clear Reconciliation Cache', 'forceClearReconciliationCaches')
      .addToUi();
  } catch (e) {
    Logger.log("UI menu could not be created from this context.");
  }
}

/**
 * Automatically finds the single file inside a designated folder and extracts its data.
 */
function processSingleFileFromFolder() {
  // ==========================================
  // CONFIGURATION: Your static Folder ID
  // ==========================================
  var FOLDER_ID = '13P_tjHmHSQ3yra29uyPpaTll9nndLrIh';

  try {
    var folder = DriveApp.getFolderById(FOLDER_ID);
    var files = folder.getFiles();

    if (!files.hasNext()) {
      Logger.log('Error: No files found in the designated folder.');
      return;
    }

    var file = files.next();
    Logger.log('Found file to process: ' + file.getName());

    // 1. Prepare and normalize the file blob data stream
    var blob = file.getBlob();

    // Explicitly enforce PDF matching structures to prevent parsing failures
    if (file.getMimeType() === 'application/pdf' || file.getName().toLowerCase().endsWith('.pdf')) {
      blob.setContentType('application/pdf');
    }

    // 2. Google Documentation Syntax Structure for Drive API v3
    var fileMetadata = {
      name: 'Temp_OCR_' + file.getName().replace(/\.[^/.]+$/, ""),
      mimeType: 'application/vnd.google-apps.document' // Instructs Drive to convert and execute OCR
    };

    var optionalArgs = {
      fields: 'id'
    };

    Logger.log('Attempting OCR engine conversion via Drive API v3...');
    var docFile;

    try {
      // Execute the native creation script matching Google's advanced API documentation
      docFile = Drive.Files.create(fileMetadata, blob, optionalArgs);
    } catch (apiError) {
      var errorStr = apiError.toString();
      if (errorStr.indexOf('Bad Request') !== -1) {
        Logger.log(' ');
        Logger.log('⚠️ --- ENCRYPTION CHECK REQUIRED --- ⚠️');
        Logger.log('Google Drive API returned a "Bad Request". This means the PDF is securely ENCRYPTED/LOCKED by the issuer.');
        Logger.log('Google cannot read or extract data from password-protected files via background scripts.');
        Logger.log('👉 FIX: Convert the PDF to an unencrypted file or take a high-quality screenshot/image of it instead.');
        Logger.log(' ');
      }
      throw apiError;
    }

    // 3. Open the temporary document to harvest the text
    var doc = DocumentApp.openById(docFile.id);
    var text = doc.getBody().getText();

    // Clean up: Trash the temporary document instantly to keep Drive clean
    DriveApp.getFileById(docFile.id).setTrashed(true);

    // 4. Process and parse text lines into the active sheet
    var lines = text.split('\n');
    var sheet = SpreadsheetApp.getActiveSpreadsheet().getActiveSheet();

    if (sheet.getLastRow() === 0) {
      sheet.appendRow([
        "Transaction date",
        "Transfer From",
        "Source Number",
        "To",
        "Recipient Number",
        "Transaction number",
        "Amount Paid",
        "Total Amount"
      ]);
      sheet.getRange("A1:H1").setFontWeight("bold");
    }

    var rowsAddedCount = 0;

    for (var i = 0; i < lines.length; i++) {
      var line = lines[i].trim();

      if (line.toLowerCase().indexOf("transaction date") !== -1 || line === "") {
        continue;
      }

      var parts = line.split(/\s{2,}/);
      if (parts.length < 4) {
        parts = line.split(" ");
      }

      var date = parts[0] || "";
      var transferFrom = "Transfer from";
      var sourceNum = parts[2] || "";
      var toWord = "to";
      var recipientNum = parts[4] || "9660050353";
      var txnNum = parts[5] || "";
      var amtPaid = parts[6] || "";
      var totalAmt = parts[7] || "";

      if (date.match(/\d{1,2}\/\d{1,2}\/\d{2,4}/) || date.match(/\d{4}-\d{1,2}-\d{1,2}/)) {
        sheet.appendRow([date, transferFrom, sourceNum, toWord, recipientNum, txnNum, amtPaid, totalAmt]);
        rowsAddedCount++;
      }
    }

    Logger.log('Success! Added ' + rowsAddedCount + ' transaction rows from: ' + file.getName());

  } catch (error) {
    Logger.log('Execution stopped: ' + error.toString());
  }
}

/**
 * Web App entry point for handling live GET requests from delivery.html
 */
function doGet(e) {
  if (!e || !e.parameter) {
    return ContentService.createTextOutput(JSON.stringify({ result: "error", message: "No parameters provided." }))
                         .setMimeType(ContentService.MimeType.JSON);
  }

  var params = e.parameter;

  // 1. GCash Reference Lookup
  if (params.action === "lookupGcashDetails") {
    return lookupGcashDetails(params.gcashRef);
  }

  // 2. Job Order Number Lookup
  if (params.action === "lookupJoDetails") {
    return lookupJoDetails(params.joNum);
  }

  // 3. Button Form Submission Handler
  if (params.action === "associateGcash") {
    return handleGcashAssociation(params.lookupGcashRef, params.lookupJoNum);
  }

  if (params.action === "extractGcashAmount") {
    return extractGcashAmountFromScreenshot(params.gcashRef);
  }

  // 5. "Attach payment to other JOs" modal — search blank/000000-ref JOs
  //    for a given customer, or by a name substring across all customers.
  if (params.action === "searchJOsForModal") {
    return searchJOsForModal(params.mode, params.customerName, params.nameQuery);
  }

  // 6. Reconciliation summary — refs where sum(POS Amount) across their
  //    JOs doesn't match the recorded GCash Trans. Amount for that ref.
  if (params.action === "getRefReconciliationSummary") {
    return getRefReconciliationSummary();
  }

  return ContentService.createTextOutput(JSON.stringify({ result: "error", message: "Invalid or missing action parameter." }))
                       .setMimeType(ContentService.MimeType.JSON);

}

/**
 * Searches for a GCash Reference # in Column N of the Delivery sheet
 * and returns matching data from columns A, D, J, and L.
 */
function lookupGcashDetails(gcashRef) {
  try {
    if (!gcashRef) {
      return ContentService.createTextOutput(JSON.stringify({ result: "error", message: "No GCash reference provided." })).setMimeType(ContentService.MimeType.JSON);
    }

    // Open the explicit Delivery Spreadsheet ID provided
    var ss = SpreadsheetApp.openById("1j6_dUObTmC479ol5FNQ-JjozhBVbQXM6ZMM5Vf96MO8");
    var sheet = ss.getSheetByName("Delivery");

    if (!sheet) {
      return ContentService.createTextOutput(JSON.stringify({ result: "error", message: "Sheet 'Delivery' not found." })).setMimeType(ContentService.MimeType.JSON);
    }

    var data = sheet.getDataRange().getValues();
    var matches = [];

    // Target columns to extract: A=0 (Timestamp), D=3 (JOR), J=9 (CustomerName), L=11 (PaymentType)
    // Column N is index 13 (A=0, B=1 ... N=13)
    for (var i = 1; i < data.length; i++) {
      var row = data[i];
      if (row.length <= 13) continue;

      var rowGcashRef = String(row[13]).trim();

      if (rowGcashRef.toLowerCase() === String(gcashRef).trim().toLowerCase()) {
        matches.push({
          // Force standard mm/dd/yy formatting for the UI display
          timestamp: row[3] instanceof Date ? Utilities.formatDate(row[3], "GMT+8", "MM/dd/yy") : String(row[3]),
          jor: String(row[0]),
          customerName: String(row[9]),
          paymentType: String(row[11]),
          gcashTransAmount: row[15] ? String(row[15]).trim() : ""   // Col P
        });
      }
    }

    if (matches.length === 0) {
      return ContentService.createTextOutput(JSON.stringify({ result: "not_found" })).setMimeType(ContentService.MimeType.JSON);
    }

    return ContentService.createTextOutput(JSON.stringify({ result: "success", data: matches })).setMimeType(ContentService.MimeType.JSON);

  } catch (err) {
    return ContentService.createTextOutput(JSON.stringify({ result: "error", message: err.message })).setMimeType(ContentService.MimeType.JSON);
  }
}


/**
 * Backs the "Attach Payment To Other JOs" modal in delivery.html.
 *
 * mode = "customerBlank": customerName is required. Returns JOs belonging to
 *        that customer where the GCash Ref (Col N) is blank or "000000".
 * mode = "byName": nameQuery is required (case-insensitive substring match
 *        against Col J, CustomerName). Same blank/000000 ref filter, but
 *        searches across ALL customers — this is the "search other
 *        customers' JOs" mode.
 *
 * Each result is enriched with:
 *  - totalAmount: read directly from Col R ("POS Amount") on the same
 *    Delivery row — a formula column filled in per-row (see
 *    backfillMissingAmountFormulas() above).
 *  - jocreatedDate: read directly from Col Q ("Created Date") on the same row.
 */
var JO_INDEX_CACHE_KEY = "blankRefJOIndex_v1";
var JO_INDEX_CACHE_TTL_SECONDS = 240; // 4 minutes — long enough to absorb repeat searches, short enough that a newly-associated JO drops out reasonably fast even if invalidateJOIndexCache() below is ever skipped
var REF_RECON_CACHE_KEY = "refReconSummary_v1";
var REF_RECON_MISMATCH_THRESHOLD = 50; // ₱ — threshold specific to the customer reconciliation view (separate from the ₱20 threshold used in the normal "attach to this JO's payment" flow)

/**
 * Builds the full list of JOs with a blank or "000000" GCash Ref (Col N),
 * across the ENTIRE Delivery sheet — not filtered by customer/name, so this
 * one result is reusable for every search mode.
 *
 * Reads a LIVE FILTER() formula's spilled output instead of scanning the
 * full ~10K-row Delivery sheet and filtering in JS. The formula (in
 * 'Helper Formulas'!A2) does:
 *   =FILTER({Delivery!A2:A, Delivery!D2:D, Delivery!J2:J, Delivery!L2:L,
 *            Delivery!N2:N, Delivery!Q2:Q, Delivery!R2:R},
 *           Delivery!A2:A<>"", (Delivery!N2:N="")+(Delivery!N2:N="000000"))
 * Google recalculates this continuously in the background regardless of
 * whether this script ever runs, so by the time we read it, the filtering
 * work is already done.
 *
 * A FILTER() output is contiguous — no blank rows are ever interspersed
 * between matches — so an open-ended read (A2:G) returns EXACTLY the
 * right number of rows.
 */
function buildJOIndex() {
  var DELIVERY_SHEET_ID = "1j6_dUObTmC479ol5FNQ-JjozhBVbQXM6ZMM5Vf96MO8";
  var INDEX_SHEET_NAME = "Helper Formulas";

  var resp = Sheets.Spreadsheets.Values.get(DELIVERY_SHEET_ID, "'" + INDEX_SHEET_NAME + "'!A2:G");
  var rows = resp.values || [];

  var candidates = [];
  for (var i = 0; i < rows.length; i++) {
    var row = rows[i];
    var jor = (row[0] !== undefined && row[0] !== null) ? String(row[0]).trim() : "";
    if (!jor) continue;

    candidates.push({
      jor: jor,
      timestamp: (row[1] !== undefined && row[1] !== null) ? String(row[1]) : "",
      customerName: (row[2] !== undefined && row[2] !== null) ? String(row[2]).trim() : "",
      paymentType: (row[3] !== undefined && row[3] !== null) ? String(row[3]).trim() : "",
      gcashRef: (row[4] !== undefined && row[4] !== null) ? String(row[4]).trim() : "",
      jocreatedDate: (row[5] !== undefined && row[5] !== null) ? String(row[5]) : "", // Col Q = "Created Date"
      totalAmount: (row[6] !== undefined && row[6] !== null) ? row[6] : ""            // Col R = "POS Amount"
    });
  }

  return candidates;
}

/**
 * Returns buildJOIndex()'s result from CacheService if a fresh copy exists
 * (script-level cache — shared across every user hitting this deployment),
 * otherwise builds it fresh and caches it.
 */
function getCachedJOIndex() {
  var cache = CacheService.getScriptCache();
  try {
    var cached = cache.get(JO_INDEX_CACHE_KEY);
    if (cached) return JSON.parse(cached);
  } catch (eRead) {
    Logger.log("getCachedJOIndex: cache read failed, rebuilding - " + eRead.message);
  }

  var fresh = buildJOIndex();
  try {
    cache.put(JO_INDEX_CACHE_KEY, JSON.stringify(fresh), JO_INDEX_CACHE_TTL_SECONDS);
  } catch (eWrite) {
    // Cache value likely exceeded CacheService's 100KB-per-key limit — fine,
    // just means every search rebuilds fresh until the candidate list shrinks.
    Logger.log("getCachedJOIndex: could not cache index (" + eWrite.message + "), continuing uncached");
  }
  return fresh;
}

/** Call after any write that changes a row's GCash Ref, so stale entries don't linger in the cache. */
function invalidateJOIndexCache() {
  try {
    var cache = CacheService.getScriptCache();
    cache.remove(JO_INDEX_CACHE_KEY);
    cache.remove(REF_RECON_CACHE_KEY); // this write also changes ref-level sums — clear both
  } catch (e) {
    Logger.log("invalidateJOIndexCache failed: " + e.message);
  }
}

/**
 * Builds the customer → GCash-ref reconciliation list: for every REAL
 * (non-blank, non-000000) GCash Ref in Delivery, grouped by customer name,
 * compares the sum of POS Amount (Col R) across every JO carrying that ref
 * against the recorded GCash Trans. Amount (Col P) for that ref.
 *
 * Returns the FULL list (every customer/ref pair, not just mismatches) with
 * a `mismatched` flag on each — the frontend lists unique customer names
 * first, then shows this same list's rows for whichever customer is picked,
 * only offering the "attach more JOs" action on rows flagged mismatched.
 *
 * Reads a live QUERY()+TEXTJOIN() grouping already computed by Sheets itself
 * in 'Helper Formulas'!J2:O.
 */
function buildRefReconciliationSummary() {
  var DELIVERY_SHEET_ID = "1j6_dUObTmC479ol5FNQ-JjozhBVbQXM6ZMM5Vf96MO8";
  var INDEX_SHEET_NAME = "Helper Formulas";

  var resp = Sheets.Spreadsheets.Values.get(DELIVERY_SHEET_ID, "'" + INDEX_SHEET_NAME + "'!J2:O");
  var rows = resp.values || [];

  var results = [];
  for (var i = 0; i < rows.length; i++) {
    var row = rows[i];
    var customerName = (row[0] !== undefined && row[0] !== null) ? String(row[0]).trim() : "";
    var ref = (row[1] !== undefined && row[1] !== null) ? String(row[1]).trim() : "";
    if (!customerName || !ref) continue;

    var sumPos = parseFloat(row[2]) || 0;
    var gcashAmt = parseFloat(row[3]) || 0;
    var joCount = parseInt(row[4], 10) || 0;
    var joList = (row[5] !== undefined && row[5] !== null) ? String(row[5]).trim() : "";
    var delta = gcashAmt - sumPos;

    results.push({
      customerName: customerName,
      gcashRef: ref,
      sumPOSAmount: sumPos,
      gcashTransAmount: gcashAmt,
      joCount: joCount,
      joList: joList,
      delta: delta,
      mismatched: Math.abs(delta) > REF_RECON_MISMATCH_THRESHOLD
    });
  }

  results.sort(function(a, b) { return Math.abs(b.delta) - Math.abs(a.delta); }); // biggest gaps first
  return results;
}

/** Same cache-wrap pattern as getCachedJOIndex() above, own key/TTL. */
function getCachedRefReconciliationSummary() {
  var cache = CacheService.getScriptCache();
  try {
    var cached = cache.get(REF_RECON_CACHE_KEY);
    if (cached) return JSON.parse(cached);
  } catch (eRead) {
    Logger.log("getCachedRefReconciliationSummary: cache read failed, rebuilding - " + eRead.message);
  }

  var fresh = buildRefReconciliationSummary();
  try {
    cache.put(REF_RECON_CACHE_KEY, JSON.stringify(fresh), JO_INDEX_CACHE_TTL_SECONDS);
  } catch (eWrite) {
    Logger.log("getCachedRefReconciliationSummary: could not cache (" + eWrite.message + "), continuing uncached");
  }
  return fresh;
}

/**
 * Called by delivery.html every time the Reconcile modal opens.
 * First repairs any Delivery rows missing their Q/R/S formulas (so they
 * can't be silently dropped from the helper sheet), then returns the
 * (cached) summary.
 */
function getRefReconciliationSummary() {
  try {
    ensureFormulasFilled_(); // fill-blanks-only; clears the cache itself if it fixed anything
    var data = getCachedRefReconciliationSummary();
    return ContentService.createTextOutput(JSON.stringify({ result: "success", data: data })).setMimeType(ContentService.MimeType.JSON);
  } catch (err) {
    return ContentService.createTextOutput(JSON.stringify({ result: "error", message: err.message })).setMimeType(ContentService.MimeType.JSON);
  }
}

function searchJOsForModal(mode, customerName, nameQuery) {
  try {
    var wantCustomer = (customerName || "").trim().toLowerCase();
    var wantQuery = (nameQuery || "").trim().toLowerCase();

    if (mode !== "customerBlank" && mode !== "byName") {
      return ContentService.createTextOutput(JSON.stringify({ result: "error", message: "Unknown or missing mode." })).setMimeType(ContentService.MimeType.JSON);
    }

    var allCandidates = getCachedJOIndex(); // fast after the first call in any given cache window

    var results = allCandidates.filter(function(c) {
      var rowCustomerLower = (c.customerName || "").toLowerCase();
      if (mode === "customerBlank") {
        return wantCustomer && rowCustomerLower === wantCustomer;
      } else {
        return wantQuery && rowCustomerLower.indexOf(wantQuery) !== -1;
      }
    });

    return ContentService.createTextOutput(JSON.stringify({ result: "success", data: results })).setMimeType(ContentService.MimeType.JSON);
  } catch (err) {
    return ContentService.createTextOutput(JSON.stringify({ result: "error", message: err.message })).setMimeType(ContentService.MimeType.JSON);
  }
}

/**
 * Searches for a Job Order Number in Column A of the Delivery sheet,
 * handles numeric formatting, and returns the matching GCash reference from Column N.
 */
function lookupJoDetails(joNum) {
  try {
    if (!joNum) {
      return ContentService.createTextOutput(JSON.stringify({ result: "error", message: "No JO number provided." })).setMimeType(ContentService.MimeType.JSON);
    }

    var ss = SpreadsheetApp.openById("1j6_dUObTmC479ol5FNQ-JjozhBVbQXM6ZMM5Vf96MO8");
    var sheet = ss.getSheetByName("Delivery");

    if (!sheet) {
      return ContentService.createTextOutput(JSON.stringify({ result: "error", message: "Sheet 'Delivery' not found." })).setMimeType(ContentService.MimeType.JSON);
    }

    var data = sheet.getDataRange().getValues();
    var matches = [];

    // Target Search Input: Convert to a clean integer number matching your sheet configuration
    var targetJoNum = Number(joNum.trim());

    // Column A (JO#) is index 0. Column N (GCash Ref) is index 13.
    // Extraction: J=9 (CustomerName), L=11 (PaymentType)
    for (var i = 1; i < data.length; i++) {
      var row = data[i];
      if (!row || row.length === 0) continue;

      // Parse Column A row contents safely to a number
      var rowJoNum = Number(row[0]);

      if (!isNaN(rowJoNum) && rowJoNum === targetJoNum) {
        matches.push({
          gcashRef: row[13] ? String(row[13]).trim() : "",
          // If you have a separate Date column (e.g. Column B), change row[0] below to row[1]
          timestamp: row[0] instanceof Date ? Utilities.formatDate(row[0], "GMT+8", "MM/dd/yy") : String(row[0]),
          customerName: row[9] ? String(row[9]).trim() : "N/A",
          paymentType: row[11] ? String(row[11]).trim() : "N/A"
        });
      }
    }

    if (matches.length === 0) {
      return ContentService.createTextOutput(JSON.stringify({ result: "not_found" })).setMimeType(ContentService.MimeType.JSON);
    }

    return ContentService.createTextOutput(JSON.stringify({ result: "success", data: matches })).setMimeType(ContentService.MimeType.JSON);

  } catch (err) {
    return ContentService.createTextOutput(JSON.stringify({ result: "error", message: err.message })).setMimeType(ContentService.MimeType.JSON);
  }
}

function doPost(e) {
  // Prevent crashes if accessed without data
  if (!e || !e.parameter) {
    return ContentService.createTextOutput(JSON.stringify({ result: "error", message: "No data payload received." }))
                         .setMimeType(ContentService.MimeType.JSON);
  }

  var params = e.parameter;

  // Intercept the bottom form's association request
  if (params.action === "associateGcash") {
    return handleGcashAssociation(params.lookupGcashRef, params.lookupJoNum);
  }

  // ... Keep all your original form processing and PDF code here completely untouched ...
}


/**
 * Saves the ref through Delivery Chat's web app (Supabase first). Returns null when the switch is off or DM_URL is not set (caller writes the tab as before),
 * { result: 'success' } when saved, { result: 'error', error, existing } when refused or unreachable (the caller must NOT fall back to the tab).
 * Script Properties (typed by hand, never posted): DM_URL = the Delivery Chat web app /exec URL, DM_ASSOC_KEY = the same value as in Delivery Chat.
 */
function dmAssociate_(ref, jo) {
  var P = PropertiesService.getScriptProperties();
  var url = P.getProperty('DM_URL'), key = P.getProperty('DM_ASSOC_KEY');
  if (!url || !key) return null;
  try {
    var r = UrlFetchApp.fetch(url, { method: 'post', payload: { action: 'inboxDmAssociate', key: key, ref: String(ref), jo: String(jo) }, muteHttpExceptions: true, followRedirects: true });
    var d = JSON.parse(r.getContentText());
    if (d && d.result === 'off') return null;
    return d;
  } catch (e) { return { result: 'error', error: 'Delivery Chat could not be reached (' + e.message + '). Nothing was changed.' }; }
}

/**
 * Finds the target JO# in Column A (index 0) of the Delivery tab,
 * and overwrites Column N (index 13) with the incoming live GCash Reference Number.
 */
function handleGcashAssociation(gcashRef, joNum) {
  // Serializes this function across concurrent requests — if two people try
  // to attach a reference to a JO at nearly the same moment, the second one
  // waits for the first to finish instead of racing it.
  var lock = LockService.getScriptLock();
  try {
    lock.waitLock(10000); // waits up to 10s for the other request to finish
  } catch (eLock) {
    return ContentService.createTextOutput(JSON.stringify({ result: "error", message: "Another update is in progress — please try again in a moment." })).setMimeType(ContentService.MimeType.JSON);
  }

  try {
    // Log parameters to the Apps Script Execution Log for debugging visibility
    Logger.log("Incoming request - gcashRef: '" + gcashRef + "', joNum: '" + joNum + "'");

    if (!gcashRef || !joNum) {
      return ContentService.createTextOutput(JSON.stringify({ result: "error", message: "Missing required inputs backend." })).setMimeType(ContentService.MimeType.JSON);
    }

    var ss = SpreadsheetApp.openById("1j6_dUObTmC479ol5FNQ-JjozhBVbQXM6ZMM5Vf96MO8");
    var sheet = ss.getSheetByName("Delivery");

    if (!sheet) {
      return ContentService.createTextOutput(JSON.stringify({ result: "error", message: "Sheet tab 'Delivery' not found." })).setMimeType(ContentService.MimeType.JSON);
    }

    var data = sheet.getDataRange().getValues();

    // Clean up input parameter: keep digits only
    var cleanTargetJo = String(joNum).toLowerCase().replace(/[^0-9]/g, '').trim();
    var rowUpdated = false;
    var incomingRef = String(gcashRef).trim();

    // ONE DIRECTION (Supabase first): when Delivery Chat's switch is on, the ref is saved in Supabase through the Delivery Chat web app and
    // Delivery Chat copies it to the tab. This script then does not write the tab. Off (or DM_URL not set): the old tab write below runs unchanged.
    var dmRes = dmAssociate_(incomingRef, joNum);
    if (dmRes && dmRes.result === "error") {
      return ContentService.createTextOutput(JSON.stringify({ result: "error", message: dmRes.error === "conflict" ? "JO# " + joNum + " was already attached to a different reference (" + dmRes.existing + "). Not overwritten; please refresh and check." : dmRes.error === "notfound" ? "Target JO# " + joNum + " was not found." : "Could not save: " + dmRes.error })).setMimeType(ContentService.MimeType.JSON);
    }
    var dmSaved = !!(dmRes && dmRes.result === "success");
    if (dmSaved) rowUpdated = true;

    // Scan Column A (index 0) for the exact or partial JO match string
    for (var i = 1; i < data.length && !dmSaved; i++) {
      if (!data[i][0]) continue;

      // Clean up sheet row value: extract numbers only to make matching foolproof
      var rowJoStr = String(data[i][0]).toLowerCase().replace(/[^0-9]/g, '').trim();

      // Match if the numeric parts align perfectly (e.g., input "12140" matches sheet "JO# 12140")
      if (rowJoStr === cleanTargetJo && cleanTargetJo !== "") {

        // Row index is (i + 1) because spreadsheet arrays are 1-indexed.
        // Column 14 is explicitly Column N.
        var targetCell = sheet.getRange(i + 1, 14);

        // Re-check what's ACTUALLY in the cell right now, inside the lock —
        // not what the caller's search showed them possibly seconds/minutes
        // ago. If someone else already attached a DIFFERENT real reference
        // in the meantime, refuse to overwrite it rather than clobbering
        // their association silently. Re-claiming with the SAME ref (or a
        // cell that's still blank/000000) is fine and proceeds normally.
        var existingRef = String(targetCell.getValue() || "").trim();
        var existingIsClaimable = (existingRef === "" || existingRef === "000000" || existingRef === incomingRef);
        if (!existingIsClaimable) {
          return ContentService.createTextOutput(JSON.stringify({
            result: "error",
            message: "JO# " + joNum + " was already attached to a different reference (" + existingRef + ") — possibly by someone else just now. Not overwritten; please refresh and check."
          })).setMimeType(ContentService.MimeType.JSON);
        }

        targetCell.setNumberFormat("@");             // Locks cell to Plain Text string layout
        targetCell.setValue(incomingRef);             // Overwrites Column N with your actual input reference

        rowUpdated = true;
        Logger.log("Successfully updated Row " + (i + 1) + " Column N with " + gcashRef);
        break;
      }
    }

    if (!rowUpdated) {
      return ContentService.createTextOutput(JSON.stringify({ result: "error", message: "Target JO# " + joNum + " was not found inside Column A." })).setMimeType(ContentService.MimeType.JSON);
    }

    invalidateJOIndexCache(); // this JO's ref just changed — don't let a stale cached search keep offering it

    // Log trace details to your external safety audit sheet
    try {
      var externalSs = SpreadsheetApp.openById("1PHoO3BshSXkv7ExXPiT3DfpTLADzCbSp3Aa0qkZT8W0");
      var mappingSheet = externalSs.getSheetByName("GcashMultiMapping");
      if (!mappingSheet) {
        mappingSheet = externalSs.insertSheet("GcashMultiMapping");
        mappingSheet.appendRow(["Timestamp", "Original GCash Ref#", "Associated JO#", "Status"]);
      }
      var timestamp = Utilities.formatDate(new Date(), "GMT+8", "MM/dd/yy HH:mm:ss");
      mappingSheet.appendRow([timestamp, String(gcashRef), String(joNum), "Associated Payment"]);
    } catch (e) {
      Logger.log("External log skipped: " + e.message);
    }

    return ContentService.createTextOutput(JSON.stringify({ result: "success", message: "JO updated with reference number successfully!" }))
                         .setMimeType(ContentService.MimeType.JSON);

  } catch (err) {
    return ContentService.createTextOutput(JSON.stringify({ result: "error", message: err.message })).setMimeType(ContentService.MimeType.JSON);
  } finally {
    lock.releaseLock();
  }
}


/**
 * Locates the screenshot(s) for a given GCash Ref# by searching:
 *  1. "Delivery" sheet  — Ref in Col N (13)  -> images in Cols F:H (5,6,7)
 *  2. "PickupReq" sheet — Ref in Col S (18)  -> images in Cols P:R (15,16,17)
 * Sends whichever images are found to Gemini and asks it to identify the
 * GCash confirmation screen and extract the amount paid.
 */
function extractGcashAmountFromScreenshot(gcashRef) {
  try {
    if (!gcashRef) {
      return ContentService.createTextOutput(JSON.stringify({ result: "error", message: "No GCash reference provided." })).setMimeType(ContentService.MimeType.JSON);
    }

    var ss = SpreadsheetApp.openById("1j6_dUObTmC479ol5FNQ-JjozhBVbQXM6ZMM5Vf96MO8");
    var targetRef = String(gcashRef).trim();
    var imageUrls = [];

    // --- 1. "Delivery" sheet: ref in Col N (13), pics in Cols F:H (5,6,7) ---
    var deliverySheet = ss.getSheetByName("Delivery");
    if (deliverySheet) {
      var dData = deliverySheet.getDataRange().getValues();
      for (var i = 1; i < dData.length; i++) {
        var row = dData[i];
        if (row.length <= 13) continue;
        if (String(row[13]).trim() === targetRef) {
          [row[5], row[6], row[7]].forEach(function(url) {
            if (url && String(url).trim() !== "") imageUrls.push(String(url).trim());
          });
          break; // first matching row is enough
        }
      }
    }

    // --- 2. If nothing found, "PickupReq" sheet: ref in Col S (18), pics in Cols P:R (15,16,17) ---
    if (imageUrls.length === 0) {
      var pickupSheet = ss.getSheetByName("PickupReq");
      if (pickupSheet) {
        var pData = pickupSheet.getDataRange().getValues();
        for (var j = 1; j < pData.length; j++) {
          var prow = pData[j];
          if (prow.length <= 18) continue;
          if (String(prow[18]).trim() === targetRef) {
            [prow[15], prow[16], prow[17]].forEach(function(url) {
              if (url && String(url).trim() !== "") imageUrls.push(String(url).trim());
            });
            break;
          }
        }
      }
    }

    if (imageUrls.length === 0) {
      return ContentService.createTextOutput(JSON.stringify({
        result: "not_found",
        message: "No screenshot found for this GCash Ref# in Delivery or PickupReq."
      })).setMimeType(ContentService.MimeType.JSON);
    }

    var geminiResult = callGeminiForAmount(imageUrls);

    if (geminiResult.amount === null) {
      return ContentService.createTextOutput(JSON.stringify({
        result: "not_found",
        message: "Screenshot(s) found but Gemini could not confidently read an amount.",
        imageUrls: imageUrls
      })).setMimeType(ContentService.MimeType.JSON);
    }

    return ContentService.createTextOutput(JSON.stringify({
      result: "success",
      amount: geminiResult.amount,
      matchedImageUrl: geminiResult.matchedImageUrl || imageUrls[0],
      imageUrls: imageUrls
    })).setMimeType(ContentService.MimeType.JSON);

  } catch (err) {
    return ContentService.createTextOutput(JSON.stringify({ result: "error", message: err.message })).setMimeType(ContentService.MimeType.JSON);
  }
}

/**
 * Downloads each Drive image, sends them to Gemini 2.5 Flash as inline base64
 * data, and asks it to identify which (if any) is a GCash payment confirmation
 * screenshot and extract the total amount sent/paid.
 * Requires Script Property "GEMINI_API_KEY" to already be set.
 */
function callGeminiForAmount(imageUrls) {
  var apiKey = PropertiesService.getScriptProperties().getProperty("GEMINI_API_KEY");
  if (!apiKey) {
    throw new Error("GEMINI_API_KEY not set in Script Properties. See setup instructions.");
  }

  var parts = [];
  parts.push({
    text: "You are reviewing 1-3 images that may include a GCash payment confirmation " +
          "screenshot, along with possibly unrelated laundry delivery photos. " +
          "Find the image that is a GCash 'Payment Sent' or 'Transaction Successful' " +
          "confirmation screen. Extract the TOTAL AMOUNT SENT/PAID shown on it (not the " +
          "remaining balance). Respond with STRICT JSON only, no markdown, no explanation, " +
          "in this exact shape: " +
          '{"amount": <number or null>, "imageIndex": <0-based index of the matched image, or null>}. ' +
          "If none of the images look like a GCash confirmation, return amount: null and imageIndex: null."
  });

  imageUrls.forEach(function(url) {
    var fileId = extractDriveFileId(url);
    if (!fileId) return;
    try {
      var blob = DriveApp.getFileById(fileId).getBlob();
      parts.push({
        inline_data: {
          mime_type: blob.getContentType() || "image/jpeg",
          data: Utilities.base64Encode(blob.getBytes())
        }
      });
    } catch (e) {
      Logger.log("Could not load image for Gemini: " + url + " — " + e.message);
    }
  });

  var payload = {
    contents: [{ parts: parts }],
    generationConfig: { temperature: 0, responseMimeType: "application/json" }
  };

  var endpoint = "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=" + apiKey;

  var response = UrlFetchApp.fetch(endpoint, {
    method: "post",
    contentType: "application/json",
    payload: JSON.stringify(payload),
    muteHttpExceptions: true
  });

  var responseData = JSON.parse(response.getContentText());

  if (responseData.error) {
    throw new Error("Gemini API error: " + responseData.error.message);
  }

  var rawText = responseData.candidates && responseData.candidates[0] &&
                responseData.candidates[0].content && responseData.candidates[0].content.parts[0].text;

  if (!rawText) return { amount: null };

  var parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch (e) {
    Logger.log("Could not parse Gemini JSON response: " + rawText);
    return { amount: null };
  }

  var matchedUrl = (parsed.imageIndex !== null && parsed.imageIndex !== undefined && imageUrls[parsed.imageIndex])
    ? imageUrls[parsed.imageIndex]
    : null;

  return {
    amount: (typeof parsed.amount === 'number') ? parsed.amount : null,
    matchedImageUrl: matchedUrl
  };
}

/**
 * Extracts the Drive file ID from a typical Drive share/view URL.
 */
function extractDriveFileId(url) {
  var match = String(url).match(/[-\w]{25,}/);
  return match ? match[0] : null;
}


function debugJO() {
  var ID = "1j6_dUObTmC479ol5FNQ-JjozhBVbQXM6ZMM5Vf96MO8";
  var target = "12809";

  // 1. What does Delivery actually hold for this JO?
  var d = Sheets.Spreadsheets.Values.get(ID, "Delivery!A2:R").values || [];
  d.forEach(function(r, i) {
    if (String(r[0]).trim() === target) {
      Logger.log("DELIVERY row " + (i + 2) + " | N=[" + (r[13] === undefined ? "undefined" : r[13]) +
                 "] J=[" + r[9] + "] Q=[" + r[16] + "] R=[" + r[17] + "]");
    }
  });

  // 2. Did it reach the helper sheet (A:G)?
  var h = Sheets.Spreadsheets.Values.get(ID, "'Helper Formulas'!A2:G").values || [];
  var found = h.filter(function(r) { return String(r[0]).trim() === target; });
  Logger.log("HELPER A:G rows total=" + h.length + " | matches for " + target + " = " + found.length);
  if (found.length) Logger.log("HELPER row: " + JSON.stringify(found[0]));

  // 3. How many of Femina's blank-ref JOs does the helper hold?
  var fem = h.filter(function(r) { return String(r[2]).toLowerCase().indexOf("femina") !== -1; });
  Logger.log("HELPER Femina rows = " + fem.length + " : " + fem.map(function(r){return r[0];}).join(", "));
}