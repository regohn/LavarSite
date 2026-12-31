function onOpen() {
  SpreadsheetApp.getUi()
    .createMenu('Receipt Tools')
    .addItem('Rescan Selected Row', 'rescanTool_showDialog')
    .addToUi();
}

var RESCAN_SHEET_NAME = 'Delivery';

// Column positions (1-indexed), based on the Delivery tab's header row.
var RESCAN_COL = {
  JO: 1,                // A
  MEDIA: 6,              // F - receipt image link (Picture1)
  CUSTOMER_NAME: 10,     // J
  PAYMENT_TYPE: 12,      // L
  GCASH_INFO: 14,        // N - reference number ("NOREF-..." placeholder lives here)
  GCASH_AMOUNT: 16,      // P
  TRANSACTION_DATE: 21   // U
};

/**
 * Opens the rescan dialog for whichever row the user currently has a cell selected in.
 * This script's spreadsheet ID is pulled the same way the rest of this project does
 * (Script Properties key "key") rather than SpreadsheetApp.getActiveSpreadsheet(),
 * since that only reliably resolves for a script bound to the sheet.
 */
function rescanTool_showDialog() {
  var scriptProp = PropertiesService.getScriptProperties();
  var docId = scriptProp.getProperty('key');
  if (!docId) {
    SpreadsheetApp.getUi().alert('Script Property "key" (spreadsheet ID) is not set. Run intialSetup() once from the target spreadsheet first.');
    return;
  }

  var sheet = SpreadsheetApp.getActiveSheet();
  if (!sheet || sheet.getName() !== RESCAN_SHEET_NAME) {
    SpreadsheetApp.getUi().alert('Please select a row on the "' + RESCAN_SHEET_NAME + '" tab first.');
    return;
  }

  var row = sheet.getActiveRange().getRow();
  if (row < 2) {
    SpreadsheetApp.getUi().alert('Please click a cell in a data row (not the header row) first.');
    return;
  }

  var html = HtmlService.createTemplateFromFile('RescanDialog');
  html.row = row;
  var output = html.evaluate().setWidth(480).setHeight(600);
  SpreadsheetApp.getUi().showModalDialog(output, 'Rescan Receipt — Row ' + row);
}

/**
 * Called by the dialog on load to fetch the selected row's current details and a
 * viewable copy of its receipt image (returned as a base64 data URI so the dialog
 * can display it without needing the Drive file to be publicly shared).
 */
function rescanTool_getRowData(row) {
  var scriptProp = PropertiesService.getScriptProperties();
  var doc = SpreadsheetApp.openById(scriptProp.getProperty('key'));
  var sheet = doc.getSheetByName(RESCAN_SHEET_NAME);

  var jo = sheet.getRange(row, RESCAN_COL.JO).getValue();
  var customerName = sheet.getRange(row, RESCAN_COL.CUSTOMER_NAME).getValue();
  var currentRef = sheet.getRange(row, RESCAN_COL.GCASH_INFO).getValue();
  var mediaLink = sheet.getRange(row, RESCAN_COL.MEDIA).getValue();

  var imageDataUri = null;
  var fileId = mediaLink ? rescanTool_extractDriveFileId(mediaLink) : null;
  if (fileId) {
    try {
      var blob = DriveApp.getFileById(fileId).getBlob();
      imageDataUri = 'data:' + blob.getContentType() + ';base64,' + Utilities.base64Encode(blob.getBytes());
    } catch (err) {
      imageDataUri = null;
    }
  }

  return {
    jo: jo,
    customerName: customerName,
    currentRef: currentRef,
    mediaLink: mediaLink,
    imageDataUri: imageDataUri,
    hasImage: !!imageDataUri
  };
}

/**
 * Called when the dialog's "Rescan with Gemini" button is clicked. Returns the parsed
 * result WITHOUT writing anything to the sheet yet — the dialog shows it for review first.
 */
function rescanTool_runGemini(row) {
  var apiKey = PropertiesService.getScriptProperties().getProperty('GEMINI_API_KEY');
  if (!apiKey) {
    throw new Error('GEMINI_API_KEY is not set in this project\'s Script Properties.');
  }

  var scriptProp = PropertiesService.getScriptProperties();
  var doc = SpreadsheetApp.openById(scriptProp.getProperty('key'));
  var sheet = doc.getSheetByName(RESCAN_SHEET_NAME);

  var mediaLink = sheet.getRange(row, RESCAN_COL.MEDIA).getValue();
  var fileId = mediaLink ? rescanTool_extractDriveFileId(mediaLink) : null;
  if (!fileId) {
    throw new Error('No valid image link found in column F for this row.');
  }

  var blob = DriveApp.getFileById(fileId).getBlob();
  var base64Data = Utilities.base64Encode(blob.getBytes());
  var mimeType = blob.getContentType();

  var parsed = rescanTool_analyzeReceipt(base64Data, mimeType, apiKey);
  if (!parsed) {
    throw new Error('Gemini could not process this image after 3 attempts.');
  }
  return parsed;
}

/**
 * Called when the dialog's "Apply to Sheet" button is clicked, after the user has
 * reviewed the Gemini result on-screen.
 */
function rescanTool_applyResult(row, data) {
  if (typeof dmOn_ === 'function' && dmOn_()) return dmRescanApply_(row, data);   // one direction: Supabase first, the timer writes the tab
  var scriptProp = PropertiesService.getScriptProperties();
  var doc = SpreadsheetApp.openById(scriptProp.getProperty('key'));
  var sheet = doc.getSheetByName(RESCAN_SHEET_NAME);

  var newRef = data.fullRefNo || data.shortRefNo;
  if (!newRef) {
    throw new Error('No reference number to apply — nothing was changed.');
  }

  sheet.getRange(row, RESCAN_COL.GCASH_INFO).setValue(newRef);
  if (data.paymentType) sheet.getRange(row, RESCAN_COL.PAYMENT_TYPE).setValue(data.paymentType);
  if (data.amount) sheet.getRange(row, RESCAN_COL.GCASH_AMOUNT).setValue(data.amount);
  if (data.transactionDate) sheet.getRange(row, RESCAN_COL.TRANSACTION_DATE).setValue(data.transactionDate);

  return 'Row ' + row + ' updated with reference ' + newRef + '.';
}

function rescanTool_extractDriveFileId(url) {
  var match = url.toString().match(/\/file\/d\/([a-zA-Z0-9_-]+)/);
  return match ? match[1] : null;
}

/**
 * Same Gemini extraction prompt/logic as analyzeGcashScreenshot() in delivery.gs,
 * kept as its own function here (rather than calling analyzeGcashScreenshot directly)
 * because that one returns a ContentService JSON response, not a plain object.
 */
function rescanTool_analyzeReceipt(base64Data, mimeType, apiKey) {
  var endpoint = "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=" + apiKey;
  var promptText = "Analyze this transaction receipt confirmation image (it could be GCash, Maya, ShopeePay, or any bank transfer confirmation layout). Extract the payment details into a raw JSON object with these exact keys: 'amount' (number, e.g. 340.00), 'fullRefNo' (string of the full reference number without spaces), 'shortRefNo' (string containing ONLY the last 6 digits of the reference number if it is GCash, OR the full reference/transaction number with spaces and symbols removed if it is any other bank layout), 'paymentType' (string, MUST be exactly 'G-Cash' if it is a GCash receipt layout, or 'Other Online Banking' if it belongs to any other bank or alternative e-wallet), and 'transactionDate' (string, the date AND time of the transaction exactly as shown on the receipt, reformatted to 'YYYY-MM-DD HH:mm:ss' in 24-hour time; if only a date with no time is visible, return 'YYYY-MM-DD'; if no date is visible anywhere on the receipt, return an empty string). IMPORTANT rules for fullRefNo/shortRefNo: only extract a number that is explicitly labeled on the receipt as a Reference No., Ref No., Reference Number, Transaction ID, Trace No., Trace Number, Approval Code, or JuanCash/RRN number. NEVER use a mobile/phone number (any number formatted like 09XXXXXXXXX or +63XXXXXXXXXX) as the reference number, even if no other number is visible — phone numbers under 'Source', 'Destination', or account holder details are never a valid reference number. NEVER use the peso amount, account balance, or any unlabeled number as a substitute. If a 'Transaction details' or 'Reference No.' section exists but appears collapsed, cut off, or its value is not actually visible/legible in the image, return an empty string for both fullRefNo and shortRefNo rather than guessing. Do NOT wrap the JSON output inside markdown code fences like ```json.";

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
  for (var attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      var response = UrlFetchApp.fetch(endpoint, options);
      var statusCode = response.getResponseCode();
      var responseText = response.getContentText();

      if (statusCode !== 200) {
        if (attempt < maxAttempts) { Utilities.sleep(1000 * Math.pow(2, attempt - 1)); continue; }
        return null;
      }

      var jsonResult = JSON.parse(responseText);
      if (!jsonResult.candidates || jsonResult.candidates.length === 0) {
        if (attempt < maxAttempts) { Utilities.sleep(1000 * Math.pow(2, attempt - 1)); continue; }
        return null;
      }

      var aiTextOutput = jsonResult.candidates[0].content.parts[0].text.trim();
      aiTextOutput = aiTextOutput.replace(/```json/g, "").replace(/```/g, "").trim();

      return JSON.parse(aiTextOutput);
    } catch (err) {
      if (attempt < maxAttempts) { Utilities.sleep(1000 * Math.pow(2, attempt - 1)); continue; }
      return null;
    }
  }
  return null;
}

function testDialogSimple() {
  var html = HtmlService.createHtmlOutput('<h1>TEST</h1>').setWidth(300).setHeight(200);
  SpreadsheetApp.getUi().showModalDialog(html, 'Test Dialog');
}