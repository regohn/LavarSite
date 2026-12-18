const SPREADSHEET_ID = "1PHoO3BshSXkv7ExXPiT3DfpTLADzCbSp3Aa0qkZT8W0";
const POS_SHEET_NAME = "POS";
const HISTORY_SHEET_NAME = "UploadHistory";
const MAX_HISTORY_ROWS = 500;

/**
 * Serve the upload.html page
 */
function doGet(e) {
  return HtmlService
    .createHtmlOutputFromFile('upload')
    .setTitle('POS CSV Upload')
    .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL);
}

/**
 * Handle uploaded CSV data
 */
function processCSV(csvData, fileName, opts) {
  const quiet = !!(opts && opts.quiet);
  const safeFileName = String(fileName || "POS_Upload.csv");

  try {
    if (!csvData || String(csvData).trim() === "") {
      throw new Error("The selected CSV file is empty.");
    }

    const rows = parseCsvToArray(String(csvData));
    if (rows.length === 0) {
      throw new Error("No rows were found in the CSV file.");
    }

    const columnCount = rows.reduce((max, row) => Math.max(max, row.length), 0);
    if (columnCount === 0) {
      throw new Error("The CSV file contains no readable columns.");
    }

    const normalizedRows = rows.map(row => {
      const normalized = row.slice();
      while (normalized.length < columnCount) normalized.push("");
      return normalized;
    });

    const ss = SpreadsheetApp.openById(SPREADSHEET_ID);
    const sheet = ss.getSheetByName(POS_SHEET_NAME);
    if (!sheet) throw new Error("Sheet 'POS' not found");

    // Clear and write the uploaded CSV block.
    sheet.getRange("F:U").clearContent();
    sheet.getRange(1, 6, normalizedRows.length, columnCount)
      .setValues(normalizedRows);

    // Clear A3:E while retaining row 2 as the formula template.
    sheet.getRange("A3:E").clearContent();

    // Extend formulas through the final uploaded row.
    const lastRow = 1 + normalizedRows.length;
    if (lastRow >= 3) {
      sheet.getRange("A2:E2").copyTo(
        sheet.getRange(3, 1, lastRow - 2, 5),
        SpreadsheetApp.CopyPasteType.PASTE_FORMULA,
        false
      );
    }

    // Recalculate so formula-derived dates are available immediately.
    SpreadsheetApp.flush();

    // Determine the date range from column B.
    const values = sheet.getRange(2, 2, Math.max(lastRow - 1, 0), 1).getDisplayValues();
    const dates = values
      .map(row => parseDisplayedDate(row[0]))
      .filter(date => date instanceof Date && !isNaN(date.getTime()));

    let minDate = null;
    let maxDate = null;
    if (dates.length > 0) {
      minDate = new Date(Math.min.apply(null, dates.map(date => date.getTime())));
      maxDate = new Date(Math.max.apply(null, dates.map(date => date.getTime())));
    }

    const rangeText = dates.length > 0
      ? `Successful Load Date range: ${formatDate(minDate)} - ${formatDate(maxDate)}`
      : "Successful Load: no valid dates found in column B";

    // Keep a private Drive copy of every accepted upload (best-effort, never blocks the load).
    // Scheduled pushes from the shop app keep only the first copy of each day.
    const today = Utilities.formatDate(new Date(), "Asia/Manila", "yyyy-MM-dd");
    const props = PropertiesService.getScriptProperties();
    const keepCopy = !quiet || props.getProperty("APP_PUSH_COPY_DAY") !== today;
    if (quiet && keepCopy) props.setProperty("APP_PUSH_COPY_DAY", today);
    const copy = !keepCopy ? { url: "", error: "" } : saveCopyToDrive_("ACCEPTED_FOLDER_ID", ACCEPTED_FOLDER_NAME,
      Utilities.formatDate(new Date(), "Asia/Manila", "yyyy-MM-dd HHmmss") + " - " + safeFileName,
      String(csvData), "Accepted POS upload. " + rangeText);
    trashOldAcceptedCopies_();

    appendUploadHistory({
      timestamp: new Date(),
      dateRange: rangeText,
      rowsLoaded: normalizedRows.length,
      fileName: safeFileName,
      status: "Success",
      notes: quiet ? "Sent by the shop app" : "",
      link: copy.url
    });

    // Email the original uploaded file as an attachment (not for scheduled pushes from the shop app).
    if (!quiet) {
    const csvBlob = Utilities.newBlob(csvData, "text/csv", safeFileName);
    GmailApp.sendEmail(
      "willmarbrin@gmail.com",
      `POS Raw Data Extract Successful | ${formatDate(minDate)} - ${formatDate(maxDate)}`,
      rangeText,
      { attachments: [csvBlob] }
    );
    }

    return {
      success: true,
      message: rangeText,
      rowsLoaded: normalizedRows.length,
      fileName: safeFileName
    };
  } catch (error) {
    const message = error && error.message ? error.message : String(error);

    try {
      appendUploadHistory({
        timestamp: new Date(),
        dateRange: "",
        rowsLoaded: 0,
        fileName: safeFileName,
        status: "Failed",
        notes: message
      });
    } catch (historyError) {
      // Preserve the original upload error if history logging is unavailable.
    }

    throw new Error(message);
  }
}

const REJECTED_FOLDER_NAME = "POS rejected uploads";
const ACCEPTED_FOLDER_NAME = "POS uploads";
const ACCEPTED_KEEP_DAYS = 30;

/**
 * Save text as a private file in a named Drive folder (folder id cached in Script Properties).
 * Returns { url, error }. Never throws.
 */
function saveCopyToDrive_(propKey, folderName, fileName, text, description) {
  try {
    const props = PropertiesService.getScriptProperties();
    let folder = null;
    const folderId = props.getProperty(propKey);
    if (folderId) { try { folder = DriveApp.getFolderById(folderId); } catch (e) { folder = null; } }
    if (!folder) {
      folder = DriveApp.createFolder(folderName);
      props.setProperty(propKey, folder.getId());
    }
    const file = folder.createFile(fileName, text, "text/csv");
    if (description) file.setDescription(description);
    return { url: file.getUrl(), error: "" };
  } catch (e) {
    return { url: "", error: String(e && e.message ? e.message : e) };
  }
}

/**
 * Move accepted-upload copies older than ACCEPTED_KEEP_DAYS to the Drive trash
 * (recoverable for 30 more days). Rejected-upload evidence is never trashed.
 */
function trashOldAcceptedCopies_() {
  try {
    const folderId = PropertiesService.getScriptProperties().getProperty("ACCEPTED_FOLDER_ID");
    if (!folderId) return;
    const cutoff = Date.now() - ACCEPTED_KEEP_DAYS * 24 * 60 * 60 * 1000;
    const files = DriveApp.getFolderById(folderId).getFiles();
    while (files.hasNext()) {
      const f = files.next();
      if (f.getDateCreated().getTime() < cutoff) f.setTrashed(true);
    }
  } catch (e) { /* ignore */ }
}
const REJECTED_MAX_CHARS = 12 * 1024 * 1024;

/**
 * Called by upload.html when its client-side check blocks a file.
 * The file is NOT processed into the POS sheet. Instead it is kept as evidence:
 * saved in the Drive folder "POS rejected uploads" and emailed to the owner as an
 * attachment with the details. Each step is best-effort; never throws.
 * Returns { sent: boolean, saved: boolean }.
 */
function reportBadUpload(info, csvData) {
  const clip = (v, n) => String(v == null ? "" : v).slice(0, n);
  const i = info || {};
  const fileName = clip(i.fileName, 200) || "POS_Upload.csv";
  const required = clip(i.required, 20);
  const covers = i.validDates > 0
    ? clip(i.min, 20) + " to " + clip(i.max, 20)
    : "no valid dates found";
  const reason = clip(i.reason, 300);
  const rows = Number(i.rows) || 0;
  const now = new Date();
  const when = Utilities.formatDate(now, "Asia/Manila", "yyyy-MM-dd HH:mm:ss") + " (Asia/Manila)";
  const stamp = Utilities.formatDate(now, "Asia/Manila", "yyyy-MM-dd HHmmss");
  const taggedName = "INCORRECT EXTRACT - " + stamp + " - " + fileName;
  const list = a => (Array.isArray(a) ? a : []).slice(0, 8).map(x => clip(x, 40)).join(" | ") || "(none)";
  const text = csvData == null ? "" : String(csvData);
  const hasFile = text.length > 0 && text.length <= REJECTED_MAX_CHARS;

  // 1) Save a copy in Drive.
  let saved = false, driveUrl = "", driveError = "";
  if (hasFile) {
    const r = saveCopyToDrive_("REJECTED_FOLDER_ID", REJECTED_FOLDER_NAME, taggedName, text,
      "Incorrect extract. Rejected by the POS upload date check on " + when + ". Reason: " + reason);
    saved = !!r.url; driveUrl = r.url; driveError = r.error;
  }

  try {
    appendUploadHistory({
      timestamp: now,
      dateRange: "",
      rowsLoaded: 0,
      fileName: fileName,
      status: "Failed",
      link: driveUrl,
      notes: "Incorrect extract - blocked by page check: " + reason + " (start on or before " + required + "). File kept for review."
    });
  } catch (e) { /* ignore */ }

  // 2) Email with the file attached.
  try {
    const body =
      "INCORRECT EXTRACT. An incorrect Lavar POS data upload was attempted and BLOCKED. Nothing was processed; the POS sheet was not changed.\n" +
      "The file is attached so you can see exactly what was extracted.\n\n" +
      "File: " + fileName + "\n" +
      "Time: " + when + "\n" +
      "Problem: " + reason + "\n" +
      "Required: the extract must start on or before the 3rd of last month (" + required + ")\n" +
      "Date range the file covers: " + covers + "\n" +
      "Rows in file: " + rows + "   (rows with a readable date: " + (Number(i.validDates) || 0) + ")\n" +
      "First date values in file: " + list(i.firstDates) + "\n" +
      "Date column used: " + (Number(i.col) + 1) + "\n" +
      "First lines of the file (raw):\n" + (Array.isArray(i.head) ? i.head.slice(0, 4).map(x => "  " + clip(x, 300)).join("\n") : "(n/a)") + "\n" +
      "Last date values in file: " + list(i.lastDates) + "\n\n" +
      (saved ? "Copy saved in Drive: " + driveUrl + "\n"
             : (hasFile ? "Drive copy could not be saved (" + driveError + ").\n"
                        : "The file was empty or too large to attach.\n")) +
      "\nThe correct dates must be entered when doing the extract.";
    const options = {};
    if (hasFile) options.attachments = [Utilities.newBlob(text, "text/csv", taggedName)];
    GmailApp.sendEmail("willmarbrin@gmail.com", "URGENT: Incorrect Lavar data upload", body, options);
    return { sent: true, saved: saved };
  } catch (e) {
    return { sent: false, saved: saved };
  }
}

/**
 * Run this once from the Apps Script editor (Run button) to approve Drive access.
 * One approval covers saving accepted copies ("POS uploads") and rejected files
 * ("POS rejected uploads"). Does nothing else.
 */
function authorizeDriveOnce() {
  DriveApp.getRootFolder();
  return "Drive access approved";
}

/**
 * Return the most recent uploads for the HTML page.
 */
function getUploadHistory() {
  const ss = SpreadsheetApp.openById(SPREADSHEET_ID);
  let sheet = ss.getSheetByName(HISTORY_SHEET_NAME);

  if (!sheet) {
    sheet = createUploadHistorySheet(ss);
  }

  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return [];

  const values = sheet
    .getRange(2, 1, lastRow - 1, 7)
    .getValues()
    .filter(row => row.some(value => value !== ""))
    .reverse()
    .slice(0, MAX_HISTORY_ROWS);

  return values.map(row => ({
    timestamp: row[0] instanceof Date
      ? Utilities.formatDate(row[0], "Asia/Manila", "yyyy-MM-dd HH:mm")
      : String(row[0] || ""),
    dateRange: String(row[1] || ""),
    rowsLoaded: row[2] || 0,
    fileName: String(row[3] || ""),
    status: String(row[4] || ""),
    notes: String(row[5] || ""),
    link: /^https:\/\/(drive|docs)\.google\.com\//.test(String(row[6] || "")) ? String(row[6]) : ""
  }));
}

/**
 * Create the upload history sheet if it does not exist.
 */
function createUploadHistorySheet(ss) {
  const sheet = ss.insertSheet(HISTORY_SHEET_NAME);
  sheet.getRange("A1:G1").setValues([[
    "Timestamp",
    "Date Range",
    "Rows Loaded",
    "File Name",
    "Status",
    "Error / Notes",
    "File Link"
  ]]);
  sheet.getRange("A1:G1")
    .setFontWeight("bold")
    .setBackground("#f1f3f4");
  sheet.setFrozenRows(1);
  sheet.autoResizeColumns(1, 7);
  return sheet;
}

/**
 * Append an upload result to the history sheet.
 */
function appendUploadHistory(entry) {
  const ss = SpreadsheetApp.openById(SPREADSHEET_ID);
  let sheet = ss.getSheetByName(HISTORY_SHEET_NAME);
  if (!sheet) sheet = createUploadHistorySheet(ss);

  sheet.appendRow([
    entry.timestamp,
    entry.dateRange,
    entry.rowsLoaded,
    entry.fileName,
    entry.status,
    entry.notes,
    entry.link || ""
  ]);
  if (!sheet.getRange("G1").getValue()) sheet.getRange("G1").setValue("File Link").setFontWeight("bold");

  const lastRow = sheet.getLastRow();
  sheet.getRange(lastRow, 1).setNumberFormat("yyyy-MM-dd HH:mm:ss");

  // Prevent the history sheet from growing without limit.
  if (lastRow > MAX_HISTORY_ROWS + 1) {
    sheet.deleteRows(2, lastRow - MAX_HISTORY_ROWS - 1);
  }
}

/**
 * Utility: robust CSV parsing
 */
function parseCsvToArray(csvString) {
  if (!csvString || csvString.trim() === "") return [];

  try {
    return Utilities.parseCsv(csvString);
  } catch (e) {
    const lines = csvString.split(/\r\n|\n/).filter(line => line.trim() !== "");
    return lines.map(line => Utilities.parseCsv(line)[0] || []);
  }
}

/**
 * Parse values displayed in column B as dates.
 */
function parseDisplayedDate(value) {
  if (!value) return null;

  if (value instanceof Date) {
    return isNaN(value.getTime()) ? null : value;
  }

  const text = String(value).trim();
  if (!text) return null;

  const ymdMatch = text.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/);
  if (ymdMatch) {
    const date = new Date(Number(ymdMatch[1]), Number(ymdMatch[2]) - 1, Number(ymdMatch[3]), 12);
    return isNaN(date.getTime()) ? null : date;
  }

  const mdyMatch = text.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/);
  if (mdyMatch) {
    const date = new Date(Number(mdyMatch[3]), Number(mdyMatch[1]) - 1, Number(mdyMatch[2]), 12);
    return isNaN(date.getTime()) ? null : date;
  }

  const date = new Date(text);
  return isNaN(date.getTime()) ? null : date;
}

/**
 * Format dates as yyyy-MM-dd (Asia/Manila)
 */
function formatDate(date) {
  if (!date) return "";
  return Utilities.formatDate(date, "Asia/Manila", "yyyy-MM-dd");
}

/**
 * Scheduled push from the Lavar shop app (HP laptop): POST JSON { key, csv, fileName }.
 * Same load as the upload page, after the same date rule (must start on or before the 3rd of
 * last month, Asia/Manila). No email (the page still emails); one Drive copy per day.
 * The key lives in Script Property APP_PUSH_KEY: run setupAppPush() once in the editor.
 */
function doPost(e) {
  const out = o => ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON);
  let body;
  try { body = JSON.parse(e && e.postData && e.postData.contents || "{}"); } catch (err) { return out({ ok: false, error: "Bad request" }); }
  const key = PropertiesService.getScriptProperties().getProperty("APP_PUSH_KEY");
  if (!key || String(body.key || "") !== key) return out({ ok: false, error: "Wrong key" });
  if (body.action === "portalLookup" || body.action === "portalAdd" || body.action === "portalUpdate") {
    try { return out(Object.assign({ ok: true }, portalFromApp_(body))); }
    catch (err) { return out({ ok: false, error: String(err && err.message || err) }); }
  }
  if (body.action === "portalPayments") {
    try { return out({ ok: true, payments: portalPaymentsSince_(String(body.since || "")) }); }
    catch (err) { return out({ ok: false, error: String(err && err.message || err) }); }
  }
  const csv = String(body.csv || "");
  const check = appPushDateCheck_(csv);
  if (!check.ok) {
    try { appendUploadHistory({ timestamp: new Date(), dateRange: "", rowsLoaded: 0, fileName: String(body.fileName || "app push"), status: "Failed", notes: "Shop app push refused: " + check.reason }); } catch (err) {}
    return out({ ok: false, error: check.reason });
  }
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(60000)) return out({ ok: false, error: "Another upload is running" });
  try {
    const r = processCSV(csv, String(body.fileName || "Lavar app push.csv"), { quiet: true });
    const portal = schedulePortalCopy_();
    return out({ ok: true, message: r.message + (portal ? "" : " (portal copy not scheduled: run setupAppPush once in the editor)"), rows: r.rowsLoaded });
  } catch (err) {
    return out({ ok: false, error: String(err && err.message || err) });
  } finally { lock.releaseLock(); }
}

// Earliest DATE CREATED (yyyy-mm-dd ...) must be on or before the 3rd of last month (Asia/Manila).
function appPushDateCheck_(csv) {
  const rows = parseCsvToArray(csv);
  if (!rows.length) return { ok: false, reason: "Empty file" };
  let col = rows[0].findIndex(h => /date\s*created/i.test(String(h)));
  if (col < 0) col = 0;
  const today = Utilities.formatDate(new Date(), "Asia/Manila", "yyyy-MM-dd");
  const y = +today.slice(0, 4), m = +today.slice(5, 7);
  const py = m === 1 ? y - 1 : y, pm = m === 1 ? 12 : m - 1;
  const need = py + "-" + String(pm).padStart(2, "0") + "-03";
  let min = null, n = 0;
  for (const r of rows) {
    const mm = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(r[col] || "").trim());
    if (!mm) continue;
    const k = mm[1] + "-" + mm[2] + "-" + mm[3]; n++;
    if (min === null || k < min) min = k;
  }
  if (!n) return { ok: false, reason: "No dates found in the DATE CREATED column" };
  if (min > need) return { ok: false, reason: "The file starts " + min + "; it must start on or before " + need };
  return { ok: true };
}

/** Run once in the editor: creates the key the shop app uses and shows it in the log. */
// After an app send, copy Freebie Combined -> LavarPOSRaw tblQueryUnionRAWALL about 2 minutes later
// (same as the UnreportedCaptureRaw script's hourly captureCombinedToUnreported), so the Payments Portal
// sees the new J.O.s without waiting for that hourly run. The delay lets Combined's formulas catch up.
function schedulePortalCopy_() {
  try {
    const pending = ScriptApp.getProjectTriggers().some(function (t) { return t.getHandlerFunction() === "copyCombinedForPortal"; });
    if (!pending) ScriptApp.newTrigger("copyCombinedForPortal").timeBased().after(2 * 60 * 1000).create();
    return true;
  } catch (err) { Logger.log("schedulePortalCopy_: " + err); return false; }
}

function copyCombinedForPortal() {
  ScriptApp.getProjectTriggers().forEach(function (t) { if (t.getHandlerFunction() === "copyCombinedForPortal") ScriptApp.deleteTrigger(t); });
  const NUM_COLS = 24, FILTER_COL = 9; // A:X; col J must be "SERVICE NAME" (the J.O.'s own row)
  const src = SpreadsheetApp.openById("1lgYM5Vi5Atkn2mB28ONnvWVXzNNBTOkCrD2OeSec-bA").getSheetByName("Combined");
  const tgt = SpreadsheetApp.openById(SPREADSHEET_ID).getSheetByName("tblQueryUnionRAWALL");
  if (!src || !tgt) throw new Error("Combined or tblQueryUnionRAWALL tab not found");
  const lastRow = src.getLastRow();
  if (lastRow < 2) return;
  const data = src.getRange(1, 1, lastRow, NUM_COLS).getValues();
  const rows = data.slice(1).filter(function (r) { return String(r[FILTER_COL]).trim().toLowerCase() === "service name"; });
  if (!rows.length) { Logger.log("copyCombinedForPortal: Combined had no J.O. rows, nothing changed"); return; }
  const output = [data[0]].concat(rows);
  tgt.getRange(1, 1, Math.max(tgt.getMaxRows(), 1), NUM_COLS).clearContent();
  if (tgt.getMaxRows() < output.length) tgt.insertRowsAfter(tgt.getMaxRows(), output.length - tgt.getMaxRows());
  tgt.getRange(1, 1, output.length, NUM_COLS).setValues(output);
  SpreadsheetApp.flush();
  Logger.log("copyCombinedForPortal: " + rows.length + " J.O.s copied");
}

// Payments Portal cash payments (LavarPaymentsFile > Payments, A:H = Timestamp, Date, Payment Type, JO#,
// Customer, Amount, Comments, UniqueID) with a JO# and a Date on/after `since` (yyyy-mm-dd), for the shop app.
function portalPaymentsSince_(since) {
  const tz = "Asia/Manila";
  const sh = SpreadsheetApp.openById("1Z5AYTJe6GH0V5zF2-l0E48Oy9dwDezuVv-KTPc8GdH8").getSheetByName("Payments");
  const last = sh.getLastRow();
  if (last < 2) return [];
  const vals = sh.getRange(2, 1, last - 1, 8).getValues();
  const ymd = v => {
    if (v instanceof Date) return Utilities.formatDate(v, tz, "yyyy-MM-dd");
    const t = String(v || "").trim(); let m;
    if ((m = t.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/))) return m[1] + "-" + ("0" + m[2]).slice(-2) + "-" + ("0" + m[3]).slice(-2);
    if ((m = t.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/))) return m[3] + "-" + ("0" + m[1]).slice(-2) + "-" + ("0" + m[2]).slice(-2);
    return "";
  };
  const actions = {};
  const ck = SpreadsheetApp.openById("1Z5AYTJe6GH0V5zF2-l0E48Oy9dwDezuVv-KTPc8GdH8").getSheetByName("ShopAppChecks");
  if (ck && ck.getLastRow() >= 2) ck.getRange(2, 2, ck.getLastRow() - 1, 3).getValues().forEach(function (r) { if (r[0]) actions[String(r[0]).trim()] = String(r[2] || ""); });
  const outRows = [];
  vals.forEach(function (r) {
    const id = String(r[7] || "").trim(), jo = String(r[3] || "").replace(/[^0-9]/g, "");
    const amount = Number(String(r[5]).replace(/[^0-9.\-]/g, "")) || 0;
    const day = ymd(r[1]) || ymd(r[0]);
    if (!id || !jo || !amount || !day || (since && day < since)) return;
    outRows.push({ id: id, jo: jo, amount: amount, date: day,
      at: r[0] instanceof Date ? r[0].toISOString() : "", type: String(r[2] || ""), action: actions[id] || "", customer: String(r[4] || ""), comments: String(r[6] || "") });
  });
  return outRows;
}

// Shop app -> Payments Portal (Payments tab A:H). Lookup a JO's portal rows, add a cash payment, or update one.
// Rows written here also get a ShopAppChecks "fyi" row so the app does not ask about its own entry again.
function portalFromApp_(b) {
  const tz = "Asia/Manila";
  const ss = SpreadsheetApp.openById("1Z5AYTJe6GH0V5zF2-l0E48Oy9dwDezuVv-KTPc8GdH8");
  const sh = ss.getSheetByName("Payments");
  const want = String(b.jo || "").replace(/[^0-9]/g, "");
  if (!want) throw new Error("No JO#");
  const fmt = v => v instanceof Date ? Utilities.formatDate(v, tz, "yyyy-MM-dd") : String(v || "");
  const note = (id, action) => {
    let ck = ss.getSheetByName("ShopAppChecks");
    if (!ck) { ck = ss.insertSheet("ShopAppChecks"); ck.appendRow(["Timestamp", "UniqueID", "JO#", "Action", "App paid", "App date paid", "App method", "Entered amount", "Entered date"]); }
    ck.appendRow([new Date(), id, "#" + want, action, b.amount || "", b.date || "", "shop app", b.amount || "", b.date || ""]);
  };
  if (b.action === "portalAdd") {
    const lock = LockService.getScriptLock(); lock.waitLock(20000);
    try {
      const id = Utilities.getUuid();
      sh.appendRow([new Date(), String(b.date || ""), "Old JO", "#" + want, String(b.customer || ""), Number(b.amount) || 0, "From shop app (" + String(b.staff || "") + ")", id]);
      note(id, "fyi");
      return { id: id };
    } finally { lock.releaseLock(); }
  }
  const last = sh.getLastRow();
  const vals = last >= 2 ? sh.getRange(2, 1, last - 1, 8).getValues() : [];
  const rows = [];
  vals.forEach(function (r, i) {
    if (String(r[3] || "").replace(/[^0-9]/g, "") !== want) return;
    rows.push({ row: i + 2, id: String(r[7] || ""), date: fmt(r[1]) || fmt(r[0]), amount: Number(String(r[5]).replace(/[^0-9.\-]/g, "")) || 0,
                type: String(r[2] || ""), customer: String(r[4] || ""), comments: String(r[6] || "") });
  });
  if (b.action === "portalLookup") return { rows: rows };
  const hit = rows.filter(function (x) { return x.id && x.id === String(b.id || ""); })[0];
  if (!hit) throw new Error("That Payments Portal row was not found");
  sh.getRange(hit.row, 2).setValue(String(b.date || hit.date));
  sh.getRange(hit.row, 6).setValue(Number(b.amount) || hit.amount);
  sh.getRange(hit.row, 7).setValue((hit.comments ? hit.comments + " | " : "") + "Updated from shop app (" + String(b.staff || "") + ") was P" + hit.amount + " " + hit.date);
  note(hit.id, "fyi");
  return { id: hit.id };
}

function setupAppPush() {
  ScriptApp.getProjectTriggers(); // asks for the trigger permission used by schedulePortalCopy_
  const props = PropertiesService.getScriptProperties();
  let key = props.getProperty("APP_PUSH_KEY");
  if (!key) { key = Utilities.getUuid().replace(/-/g, ""); props.setProperty("APP_PUSH_KEY", key); }
  Logger.log("Shop app key: " + key);
  return key;
}
