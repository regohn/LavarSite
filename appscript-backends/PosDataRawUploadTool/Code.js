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
function processCSV(csvData, fileName) {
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

    appendUploadHistory({
      timestamp: new Date(),
      dateRange: rangeText,
      rowsLoaded: normalizedRows.length,
      fileName: safeFileName,
      status: "Success",
      notes: ""
    });

    // Email the original uploaded file as an attachment.
    const csvBlob = Utilities.newBlob(csvData, "text/csv", safeFileName);
    GmailApp.sendEmail(
      "willmarbrin@gmail.com",
      `POS Raw Data Extract Successful | ${formatDate(minDate)} - ${formatDate(maxDate)}`,
      rangeText,
      { attachments: [csvBlob] }
    );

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

/**
 * Called by upload.html when its client-side check blocks a file.
 * Logs the blocked attempt and emails an urgent alert. Best-effort: never throws.
 */
function reportBadUpload(info) {
  const clip = (v, n) => String(v == null ? "" : v).slice(0, n);
  const i = info || {};
  const fileName = clip(i.fileName, 200);
  const required = clip(i.required, 20);
  const covers = i.validDates > 0
    ? clip(i.min, 20) + " to " + clip(i.max, 20)
    : "no valid dates found";
  const reason = clip(i.reason, 300);
  const rows = Number(i.rows) || 0;
  const when = Utilities.formatDate(new Date(), "Asia/Manila", "yyyy-MM-dd HH:mm:ss") + " (Asia/Manila)";

  try {
    appendUploadHistory({
      timestamp: new Date(),
      dateRange: "",
      rowsLoaded: 0,
      fileName: fileName,
      status: "Failed",
      notes: "Blocked by page check: " + reason + " Required " + required + "."
    });
  } catch (e) { /* ignore */ }

  try {
    // At most one email per 30 seconds, so the endpoint cannot be used to flood the inbox.
    const cache = CacheService.getScriptCache();
    if (cache.get("badUploadMail")) return { sent: false, throttled: true };
    cache.put("badUploadMail", "1", 30);

    const body =
      "An incorrect Lavar POS data upload was attempted and BLOCKED. Nothing was uploaded; the POS sheet was not changed.\n\n" +
      "File: " + fileName + "\n" +
      "Time: " + when + "\n" +
      "Missing required date: " + required + " (1st day of last month)\n" +
      "Date range the file covers: " + covers + "\n" +
      "Rows in file: " + rows + "\n" +
      "Problem: " + reason + "\n\n" +
      "Re-export the POS extract so it includes the required date and upload it again.";
    GmailApp.sendEmail("willmarbrin@gmail.com", "URGENT: Incorrect Lavar data upload", body);
    return { sent: true };
  } catch (e) {
    return { sent: false };
  }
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
    .getRange(2, 1, lastRow - 1, 6)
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
    notes: String(row[5] || "")
  }));
}

/**
 * Create the upload history sheet if it does not exist.
 */
function createUploadHistorySheet(ss) {
  const sheet = ss.insertSheet(HISTORY_SHEET_NAME);
  sheet.getRange("A1:F1").setValues([[
    "Timestamp",
    "Date Range",
    "Rows Loaded",
    "File Name",
    "Status",
    "Error / Notes"
  ]]);
  sheet.getRange("A1:F1")
    .setFontWeight("bold")
    .setBackground("#f1f3f4");
  sheet.setFrozenRows(1);
  sheet.autoResizeColumns(1, 6);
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
    entry.notes
  ]);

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
