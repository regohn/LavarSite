var sheetName = 'Delivery';
var uploadFolderID = '1L_Me8mQr0M6qNje1OkLgd8mx5FRrYpyr';

var scriptProp = PropertiesService.getScriptProperties();

function intialSetup() {
  scriptProp.setProperty('key', '1j6_dUObTmC479ol5FNQ-JjozhBVbQXM6ZMM5Vf96MO8');
  // One-time setup: also set the approval-email recipient (used by sendApprovalEmail):
  // scriptProp.setProperty('APPROVAL_EMAIL_ADDRESS', 'someone@example.com');
}

function doPost(e) {
  console.log("doPost action: " + (e.parameter.action || "form-submit"));
  // -----------------------------------------------------------------
  // 1. SECURE INTERCEPT: Handle Real-time Gemini 2.5 OCR Requests First
  // -----------------------------------------------------------------
  if (e.parameter.action === "analyzeGcash") {
    return analyzeGcashScreenshot(e.parameter.base64Data, e.parameter.mimeType);
  }

  // Payment Inbox (paymentinbox.html): every action that starts with "inbox", and the shop app's keyed "app..." actions, is handled in PaymentInbox.js
  if (/^(inbox|app[A-Z])/.test(String(e.parameter.action || ''))) {
    return paymentInboxPost_(e);
  }

  // NEW: Catch action hook routing for non-GCash transaction slips
  if (e.parameter.action === "analyzeOtherOnline") {
    return analyzeOtherOnlineScreenshot(e.parameter.base64Data, e.parameter.mimeType);
  }  

  // NEW: Send an "IMPORTANT FOR APPROVAL" email from the script's own account
  if (e.parameter.action === "sendApprovalEmail") {
    return sendApprovalEmail(e.parameter);
  }

  // -----------------------------------------------------------------
  // 2. STANDARD ROUTE: Process Queued Form Submissions / Updates
  // -----------------------------------------------------------------
  const lock = LockService.getScriptLock();
  lock.waitLock(10000);

  try {
    const doc = SpreadsheetApp.openById(scriptProp.getProperty("key"));
    const sheet = doc.getSheetByName(sheetName);

    // Normalizes "Payment Type", "PaymentType", "payment_type" etc. to the same key
    // so header/field name matching doesn't silently break on spacing differences.
    const normalizeKey = (s) => String(s).toLowerCase().replace(/[^a-z0-9]/g, '');

    // Guard: a delivery submit always carries a JOR. A POST without one (a poller, a ping, an unknown action) must not add a row.
    // Before this guard such requests added a row with only a timestamp and a UID (251 of them by 2026-12-31).
    var hasJor = false;
    for (const pk in e.parameter) {
      if (normalizeKey(pk) === "jor" && String(e.parameter[pk] || "").trim() !== "") { hasJor = true; break; }
    }
    if (!hasJor) {
      Logger.log("delivery form route: ignored a POST with no JOR. action=" + (e.parameter.action || "") + " keys=" + Object.keys(e.parameter || {}).join(","));
      return ContentService.createTextOutput(
        JSON.stringify({ result: "error", error: "No JOR in this request. Nothing was saved." })
      ).setMimeType(ContentService.MimeType.JSON);
    }

    const headers = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0];
    const normalizedHeaders = headers.map(h => normalizeKey(h));
    const uidParam = e.parameter["unique_id"] || e.parameter["UniqueID"] || "";
    const uidColIndex = normalizedHeaders.indexOf("uniqueid");

    let targetRow = null;
    if (uidColIndex > -1 && uidParam && !dmOn_()) {          // one direction: the tab is not read to decide new or update
      const uidValues = sheet.getRange(2, uidColIndex + 1, sheet.getLastRow() - 1).getValues();
      for (let i = 0; i < uidValues.length; i++) {
        const cellVal = uidValues[i][0];
        if (cellVal && cellVal.toString().trim() === uidParam.toString().trim()) {
          targetRow = i + 2;
          break;
        }
      }
    }

    const isUpdate = targetRow !== null;
    const rowData = headers.map((header, index) => {
      const normalizedHeader = normalizedHeaders[index];

      if (normalizedHeader === "timestamp") {
        return new Date();
      }

      if (normalizedHeader === "uniqueid") {
        return uidParam || ('UID-' + new Date().toISOString().replace(/[:.]/g, '-') + '-' + Math.floor(Math.random() * 10000));
      }

      let paramValue = "";
      for (const key in e.parameter) {
        if (normalizeKey(key) === normalizedHeader) {
          paramValue = e.parameter[key];
          break;
        }
      }

      return paramValue || "";
    });

    // Handle media uploads
    const mediaFields = ["media", "media2", "media3"];
    mediaFields.forEach(field => {
      const idx = normalizedHeaders.indexOf(field);
      if (idx > -1) {
        if (e.parameter[field]) {
          try {
            const base64Data = e.parameter[field];
            const blob = Utilities.newBlob(
              Utilities.base64Decode(base64Data),
              MimeType.JPEG,
              `Lavar_Delivery_${field}_${new Date().toISOString().replace(/[:.]/g, "-")}.jpg`
            );
            const folder = DriveApp.getFolderById(uploadFolderID);
            const file = folder.createFile(blob);
            rowData[idx] = file.getUrl();
          } catch (err) {
            Logger.log(`Error uploading ${field}: ${err}`);
          }
        } else if (isUpdate) {
          const existingValue = sheet.getRange(targetRow, idx + 1).getValue();
          rowData[idx] = existingValue;
        }
      }
    });

    // New row: Created Date, POS Amount and POS Name are written as plain values (no formulas), looked up the same way as the Delivery Chat does.
    if (!isUpdate) {
      try {
        const posBase = {};
        const jorIdx = normalizedHeaders.indexOf("jor");
        piPosValuesInto_(posBase, jorIdx > -1 ? rowData[jorIdx] : "");
        ["createddate", "posamount", "posname"].forEach(function (nm) {
          const ix = normalizedHeaders.indexOf(nm);
          if (ix > -1 && posBase[nm] !== undefined && !rowData[ix]) rowData[ix] = posBase[nm];
        });
      } catch (ePos) { Logger.log("POS values for new row: " + ePos); }
    }

    // One direction (DeliveryMain.js): the row is saved to Supabase and the timer writes the tab. Nothing below touches the sheet.
    if (dmOn_()) {
      const saved = dmSaveFormRow_(rowData, headers);
      return ContentService.createTextOutput(
        JSON.stringify({ result: "success", updated: !saved.inserted, unique_id: saved.uid })
      ).setMimeType(ContentService.MimeType.JSON);
    }

    // Determine which row we're about to write to
    const destinationRow = isUpdate ? targetRow : (sheet.getLastRow() + 1);

    // Ensure the GCash / Other Online Payment reference is stored as Plain Text.
    const gcashInfoColIndex = normalizedHeaders.indexOf("gcashinfo");
    if (gcashInfoColIndex > -1) {
      sheet.getRange(destinationRow, gcashInfoColIndex + 1).setNumberFormat("@");
    }

    if (isUpdate) {
      sheet.getRange(targetRow, 1, 1, rowData.length).setValues([rowData]);
    } else {
      const nextRow = destinationRow;
      sheet.getRange(nextRow, 1, 1, rowData.length).setValues([rowData]);
      
      // Set dynamic formula for "deliverednorequest" in Column M
      const deliveredNoRequestColIndex = normalizedHeaders.indexOf("deliverednorequest") + 1;
      if (deliveredNoRequestColIndex > 0) {
        const formula = `=IF(K${nextRow}="Delivery",IF(COUNTIFS(PickupReq!N:N,A${nextRow})=0,"no request",""),"")`;
        sheet.getRange(nextRow, deliveredNoRequestColIndex).setFormula(formula);
      }
    }

    // Ensure formula-driven columns always have a formula on write — mirrors
    // the equivalent one-time catch-up functions in the OTHER Apps Script
    // project (jodeliveryrequest.gs: backfillMissingAmountFormulas() /
    // backfillMissingCreatedDateFormulas()). This runs automatically on
    // every write instead, so these columns never fall behind again for
    // rows created from here on — the modal's searchJOsForModal() reads
    // both columns directly off this same row.
    function ensureFormulaColumn(headerNameLower, columnLabel) {
      try {
        var colIndex = normalizedHeaders.indexOf(headerNameLower) + 1; // 1-based, 0 if not found
        if (colIndex > 0) {
          var targetCell = sheet.getRange(destinationRow, colIndex);
          if (!targetCell.getFormula()) {
            var sourceCell = sheet.getRange(2, colIndex); // row 2 of that column
            var srcF = sourceCell.getFormula();
            if (srcF && !/^=\s*arrayformula\s*\(/i.test(srcF)) {   // an array formula in row 2 already fills every row: never copy it down
              sourceCell.copyTo(targetCell);
            }
          }
        }
      } catch (eFormula) {
        Logger.log("Could not backfill " + columnLabel + " formula for row " + destinationRow + ": " + eFormula.message);
      }
    }
    // Created Date (Q), POS Amount (R) and POS Name (S) are plain values now (written above), no formula is copied down.

    try { dsSyncRows([destinationRow]); } catch (eDs) { /* side-by-side copy in public.deliveries never blocks a save */ }

    // Return UID for tracking
    let returnedUID = "unknown";
    if (uidColIndex > -1) {
      returnedUID = rowData[uidColIndex];
    } else {
      const fallbackIndex = normalizedHeaders.indexOf("uniqueid");
      if (fallbackIndex > -1) {
        returnedUID = rowData[fallbackIndex];
      }
    }

    return ContentService.createTextOutput(
      JSON.stringify({ result: "success", updated: isUpdate, unique_id: returnedUID })
    ).setMimeType(ContentService.MimeType.JSON);

  } catch (error) {
    Logger.log(error.stack || error.message);
    return ContentService.createTextOutput(
      JSON.stringify({ result: "error", error: error.message })
    ).setMimeType(ContentService.MimeType.JSON);
  } finally {
    lock.releaseLock();
  }
}

/**
 * Securely communicates with the Gemini API using properties stored on the server side
 */
/**
 * Securely communicates with the Gemini API using properties stored on the server side
 */
function analyzeGcashScreenshot(base64Data, mimeType, keepFullRef) {
  var apiKey = PropertiesService.getScriptProperties().getProperty('GEMINI_API_KEY');
  if (!apiKey) {
    return ContentService.createTextOutput(JSON.stringify({ error: "Backend error: GEMINI_API_KEY is not configured in Script Properties." }))
                         .setMimeType(ContentService.MimeType.JSON);
  }

  var endpoint = "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=" + apiKey;
  var promptText = "Analyze this transaction receipt confirmation image (it could be GCash, Maya, ShopeePay, or any bank transfer confirmation layout). Extract the payment details into a raw JSON object with these exact keys: 'amount' (number, e.g. 340.00), 'fullRefNo' (string of the full reference number without spaces), 'shortRefNo' (string containing ONLY the last 6 digits of the reference number if it is GCash, OR the full reference/transaction number with spaces and symbols removed if it is any other bank layout), 'paymentType' (string, MUST be exactly 'G-Cash' if it is a GCash receipt layout, or 'Other Online Banking' if it belongs to any other bank or alternative e-wallet), and 'transactionDate' (string, the date AND time of the transaction exactly as shown on the receipt, reformatted to 'YYYY-MM-DD HH:mm:ss' in 24-hour time; if only a date with no time is visible, return 'YYYY-MM-DD'; if no date is visible anywhere on the receipt, return an empty string). IMPORTANT rules for fullRefNo/shortRefNo: only extract a number that is explicitly labeled on the receipt as a Reference No., Ref No., Reference Number, Transaction ID, Trace No., Trace Number, Approval Code, or JuanCash/RRN number. NEVER use a mobile/phone number (any number formatted like 09XXXXXXXXX or +63XXXXXXXXXX) as the reference number, even if no other number is visible — phone numbers under 'Source', 'Destination', or account holder details are never a valid reference number. NEVER use the peso amount, account balance, or any unlabeled number as a substitute. If a 'Transaction details' or 'Reference No.' section exists but appears collapsed, cut off, or its value is not actually visible/legible in the image, return an empty string for both fullRefNo and shortRefNo rather than guessing. Do NOT wrap the JSON output inside markdown code fences like ```json.";
  // Delivery Inbox, Other Online Banking: keep the reference exactly as printed (letters, numbers and symbols, no spaces).
  if (keepFullRef) promptText += " OVERRIDE for any receipt that is NOT GCash: fullRefNo and shortRefNo must both be the complete reference/transaction number copied exactly as printed on the receipt, keeping letters (same upper/lower case), digits and symbols such as - _ / . : #, only removing spaces. Do NOT remove letters or symbols and do NOT shorten it.";

  var payload = {
    "contents": [{
      "parts": [
        { "text": promptText },
        { "inlineData": { "mimeType": mimeType, "data": base64Data } }
      ]
    }],
    "generationConfig": {
      "thinkingConfig": { "thinkingBudget": 0 },
      "responseMimeType": "application/json"
    }
  };

  var options = {
    "method": "post",
    "contentType": "application/json",
    "payload": JSON.stringify(payload),
    "muteHttpExceptions": true
  };

  var maxAttempts = 3;
  var lastError = "Unknown error";

  for (var attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      var t0 = new Date().getTime();
      var response = UrlFetchApp.fetch(endpoint, options);
      console.log("Gemini call attempt " + attempt + " took " + (new Date().getTime() - t0) + "ms");

      var statusCode = response.getResponseCode();
      var responseText = response.getContentText();

      if (statusCode !== 200) {
        lastError = "Gemini API returned status " + statusCode + ".";
        Logger.log(lastError + " Body: " + responseText.substring(0, 300));
        if (attempt < maxAttempts) { Utilities.sleep(1000 * Math.pow(2, attempt - 1)); continue; }
        break;
      }

      var jsonResult = JSON.parse(responseText);

      if (!jsonResult.candidates || jsonResult.candidates.length === 0) {
        lastError = "Gemini did not return a result (image may have been flagged or unreadable).";
        if (attempt < maxAttempts) { Utilities.sleep(1000 * Math.pow(2, attempt - 1)); continue; }
        break;
      }

      var aiTextOutput = jsonResult.candidates[0].content.parts[0].text.trim();

      // Sanitize unintended markdown wraps
      aiTextOutput = aiTextOutput.replace(/```json/g, "").replace(/```/g, "").trim();

      // Validate the response is actually parseable JSON BEFORE handing it to the client.
      // Gemini occasionally adds stray text despite instructions; catching that here
      // means we retry automatically instead of the browser getting a broken response.
      var parsedCheck;
      try {
        parsedCheck = JSON.parse(aiTextOutput);
      } catch (parseErr) {
        lastError = "Gemini returned an unparseable response on this attempt.";
        Logger.log(lastError + " Raw output: " + aiTextOutput);
        if (attempt < maxAttempts) { Utilities.sleep(1000 * Math.pow(2, attempt - 1)); continue; }
        break;
      }

      // Success
      return ContentService.createTextOutput(JSON.stringify(parsedCheck))
                           .setMimeType(ContentService.MimeType.JSON);

    } catch (err) {
      lastError = "Internal Server Exception: " + err.toString();
      if (attempt < maxAttempts) { Utilities.sleep(1000 * Math.pow(2, attempt - 1)); }
    }
  }

  return ContentService.createTextOutput(JSON.stringify({ error: lastError }))
                       .setMimeType(ContentService.MimeType.JSON);
}


/**
 * Securely communicates with Gemini API to decode generic payment receipts (Maya, Bank transfers, etc.)
 */
function analyzeOtherOnlineScreenshot(base64Data, mimeType) {
  try {
    var apiKey = PropertiesService.getScriptProperties().getProperty('GEMINI_API_KEY');
    if (!apiKey) {
      return ContentService.createTextOutput(JSON.stringify({ error: "Backend error: GEMINI_API_KEY is not configured in Script Properties." }))
                           .setMimeType(ContentService.MimeType.JSON);
    }

    var endpoint = "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=" + apiKey;
    
    // Explicit prompt forcing raw string formatting rules
    var promptText = "Analyze this online banking or payment transaction receipt screenshot. Extract the payment data into a raw JSON object with these exact keys: 'amount' (numeric value only, e.g. 250.00), and 'refNo' (string of the reference number or transaction ID with all spaces, hyphens, dashes, or special symbols removed). Output ONLY the raw JSON object. Do not include markdown code fences like ```json or any conversational text.";
    
    var payload = {
      "contents": [{
        "parts": [
          { "text": promptText },
          { "inlineData": { "mimeType": mimeType, "data": base64Data } }
        ]
      }],
      "generationConfig": {
        "thinkingConfig": { "thinkingBudget": 0 },
        "responseMimeType": "application/json"
      }
    };
    
    var options = {
      "method": "post",
      "contentType": "application/json",
      "payload": JSON.stringify(payload),
      "muteHttpExceptions": true
    };
    
    var response = UrlFetchApp.fetch(endpoint, options);
    var responseText = response.getContentText();
    var jsonResult = JSON.parse(responseText);
    
    if (!jsonResult.candidates || jsonResult.candidates.length === 0) {
      return ContentService.createTextOutput(JSON.stringify({ error: "Gemini was unable to parse this image layout." }))
                           .setMimeType(ContentService.MimeType.JSON);
    }

    var aiTextOutput = jsonResult.candidates[0].content.parts[0].text.trim();
    
    // Sanitize any unintended markdown fences
    aiTextOutput = aiTextOutput.replace(/^```json/i, "").replace(/^```/g, "").replace(/```$/g, "").trim();
    
    // Parse on the backend first to handle key discrepancies safely
    var parsedObj = JSON.parse(aiTextOutput);
    
    // Look for common alternative naming structures Gemini might use based on the bank branding
    var rawRefNo = parsedObj.refNo || parsedObj.ref_no || parsedObj.referenceNo || parsedObj.transactionId || parsedObj.transaction_id || "";
    var finalAmount = parsedObj.amount || 0;
    
    // Clean up any remaining spaces, hyphens, or special symbols automatically
    var cleanedRefNo = rawRefNo.toString().replace(/[^A-Za-z0-9]/g, "");
    
    // Package a clean, normalized JSON payload to send back to the web form
    return ContentService.createTextOutput(JSON.stringify({
      refNo: cleanedRefNo,
      amount: finalAmount
    })).setMimeType(ContentService.MimeType.JSON);
                         
  } catch (err) {
    return ContentService.createTextOutput(JSON.stringify({ error: "Internal Server Exception: " + err.toString() }))
                         .setMimeType(ContentService.MimeType.JSON);
  }
}

/**
 * Sends an "IMPORTANT FOR APPROVAL" email from the script's own Google account
 * (via MailApp) when a scanned GCash receipt turns out to be ~3+ months old.
 * Recipient is read from Script Properties (APPROVAL_EMAIL_ADDRESS) rather than
 * hardcoded, so it can be changed without editing code — set it once via:
 *   PropertiesService.getScriptProperties().setProperty('APPROVAL_EMAIL_ADDRESS', 'someone@example.com');
 * (e.g. run that line once from intialSetup() or the Apps Script editor's console).
 */
function sendApprovalEmail(params) {
  try {
    var recipient = PropertiesService.getScriptProperties().getProperty('APPROVAL_EMAIL_ADDRESS');
    if (!recipient) {
      return ContentService.createTextOutput(JSON.stringify({ error: "APPROVAL_EMAIL_ADDRESS is not configured in Script Properties." }))
                           .setMimeType(ContentService.MimeType.JSON);
    }

    var jor = params.jor || "(no JO#)";
    var customerName = params.customerName || "(no customer name)";
    var gcashRef = params.gcashRef || "N/A";
    var amount = params.amount || "N/A";
    var receiptDate = params.receiptDate || "N/A";
    var monthsAgo = params.monthsAgo || "several";

    var subject = "IMPORTANT FOR APPROVAL: JO Payment of " + jor + " - " + customerName;
    var body = "JO#: " + jor + "\n" +
               "Customer: " + customerName + "\n" +
               "GCash Ref: " + gcashRef + "\n" +
               "Amount: \u20b1" + amount + "\n" +
               "Receipt Date: " + receiptDate + "\n\n" +
               "This payment receipt is dated approximately " + monthsAgo + " month(s) ago and requires approval before processing.";

    MailApp.sendEmail({
      to: recipient,
      subject: subject,
      body: body
    });

    return ContentService.createTextOutput(JSON.stringify({ result: "success" }))
                         .setMimeType(ContentService.MimeType.JSON);
  } catch (err) {
    return ContentService.createTextOutput(JSON.stringify({ error: "Failed to send approval email: " + err.toString() }))
                         .setMimeType(ContentService.MimeType.JSON);
  }
}
/**
 * Looks up a JO#'s creation date from the separate "Combined" master sheet
 * (spreadsheet ID 1lgYM5Vi5Atkn2mB28ONnvWVXzNNBTOkCrD2OeSec-bA, tab "RecentPOS").
 * JO# lives in column C; the creation date lives under the "DATECreatedR" header
 * (expected column D, but located dynamically by header name in case columns shift).
 *
 * NOTE: this function only performs the lookup. It must be CALLED from your doGet(e)
 * function (which lives in a different file in this same Apps Script project) — add
 * a line like:
 *     data.JOCreatedDate = getJOCreatedDate(e.parameter.JO);
 * right before doGet returns its JSON response, so the front-end can read it.
 */
function getJOCreatedDate(joNumber) {
  try {
    if (!joNumber) return null;

    var COMBINED_SHEET_ID = "1lgYM5Vi5Atkn2mB28ONnvWVXzNNBTOkCrD2OeSec-bA";

    // Was: SpreadsheetApp.openById(...) + createTextFinder(). Opening a large,
    // multi-tab spreadsheet via SpreadsheetApp carries real overhead on its own
    // — this switches to the Advanced Sheets API instead, same fix already
    // applied to the Delivery-sheet lookup in deliverysearchJOcodegs.gs.
    var normalizeKey = function (s) { return String(s).toLowerCase().replace(/[^a-z0-9]/g, ''); };

    function colLetter(n) { // 1-based column number -> "A", "B", ..., "AA", ...
      var letter = "";
      while (n > 0) {
        var rem = (n - 1) % 26;
        letter = String.fromCharCode(65 + rem) + letter;
        n = Math.floor((n - 1) / 26);
      }
      return letter;
    }

    // Locate the "DATECreatedR" column dynamically (expected to be column D)
    var headerResp = Sheets.Spreadsheets.Values.get(COMBINED_SHEET_ID, "RecentPOS!1:1");
    var headers = (headerResp.values && headerResp.values[0]) || [];
    var dateColIndex = 4; // fallback to column D
    for (var i = 0; i < headers.length; i++) {
      if (normalizeKey(headers[i]) === normalizeKey("DATECreatedR")) {
        dateColIndex = i + 1; // 1-based
        break;
      }
    }
    var dateColLetter = colLetter(dateColIndex);

    // Sheet values in Column C are stored WITH a leading "#" (e.g. "#26435"),
    // but the JO# arriving from the search field is plain digits (e.g. "26403").
    var target = String(joNumber).trim().replace(/^#/, '');

    var batch = Sheets.Spreadsheets.Values.batchGet(COMBINED_SHEET_ID, {
      ranges: [
        "RecentPOS!C2:C",                                     // 0: JO#
        "RecentPOS!" + dateColLetter + "2:" + dateColLetter   // 1: DATECreatedR
      ]
    });
    var joCol = (batch.valueRanges[0] && batch.valueRanges[0].values) || [];
    var dateCol = (batch.valueRanges[1] && batch.valueRanges[1].values) || [];

    for (var r = 0; r < joCol.length; r++) {
      var rawKey = (joCol[r] && joCol[r][0] !== undefined) ? String(joCol[r][0]).trim() : "";
      var cleanKey = rawKey.replace(/^#/, '');
      if (cleanKey === target) {
        var dateVal = (dateCol[r] && dateCol[r][0] !== undefined) ? dateCol[r][0] : null;
        return dateVal ? String(dateVal) : null;
      }
    }

    return null; // JO# not found in the RecentPOS sheet

  } catch (err) {
    Logger.log("getJOCreatedDate error: " + err.toString());
    return null;
  }
}

function grantPermissionsTest() {
  // Adding this option prevents Apps Script from crashing on a 404 response code
  var options = {
    "muteHttpExceptions": true
  };
  
  UrlFetchApp.fetch("https://generativelanguage.googleapis.com/", options);
  Logger.log("Permissions successfully granted and verified!");
}


function testJOCreatedDateLookup() {
  var result = getJOCreatedDate("26405");
  Logger.log("Result for JO 26405: " + JSON.stringify(result));
}