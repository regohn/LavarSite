function doGet(e) {
  var joNumber = e.parameter.JO;

  if (!joNumber) {
    return ContentService
      .createTextOutput(JSON.stringify({ result: "error", message: "JO number is required." }))
      .setMimeType(ContentService.MimeType.JSON);
  }

  var target = joNumber.trim();

  // ----------------- SEARCH IN ORIGINAL SHEET (via Advanced Sheets API) -----------------
  var result1 = null;
  var SHEET1_ID = '1Y8czxgFdDx3Wd5QXN85QD1LNoR-yIRUe2L0KTq0bJuc';
  var SHEET1_NAME = 'Form Responses 1';
  try {
    // Bulk-fetch just column B (the JO# search key) via the Advanced Sheets API.
    // Unlike SpreadsheetApp.openById(), this reads Google's already-computed cached
    // values directly rather than forcing live IMPORTRANGE/XLOOKUP recalculation —
    // which is what was making SpreadsheetApp-based reads take 10-27+ seconds here,
    // since columns J and N on this sheet are heavy cross-file IMPORTRANGE+XLOOKUP
    // formulas, and simply opening the spreadsheet was forcing them to resolve.
    var colBResponse = Sheets.Spreadsheets.Values.get(SHEET1_ID, SHEET1_NAME + '!B2:B');
    var colBValues = colBResponse.values || [];

    var matchedRowIndex = -1;
    for (var i = 0; i < colBValues.length; i++) {
      var cellVal = colBValues[i][0];
      var cellStr = (cellVal !== undefined && cellVal !== null) ? cellVal.toString().trim() : "";
      if (cellStr === target) {
        matchedRowIndex = i;
        break;
      }
    }

    if (matchedRowIndex !== -1) {
      var row1 = matchedRowIndex + 2; // +2 because the bulk fetch started at row 2

      // Fetch C..H and J..K for just this one matched row, still deliberately
      // skipping column I (unused, and one of the heavy formula columns).
      var leftResp = Sheets.Spreadsheets.Values.get(SHEET1_ID, SHEET1_NAME + '!C' + row1 + ':H' + row1);
      var rightResp = Sheets.Spreadsheets.Values.get(SHEET1_ID, SHEET1_NAME + '!J' + row1 + ':K' + row1);
      var rowValsLeft = (leftResp.values && leftResp.values[0]) || [];
      var rowValsRight = (rightResp.values && rightResp.values[0]) || [];

      var colC = rowValsLeft[0] !== undefined ? rowValsLeft[0] : "";
      var colD = rowValsLeft[1] !== undefined ? rowValsLeft[1] : "";
      var colE = rowValsLeft[2] !== undefined ? rowValsLeft[2] : "";
      var colJ = rowValsRight[0] !== undefined ? rowValsRight[0] : "";
      var colK = rowValsRight[1] !== undefined ? rowValsRight[1] : "";

      if (colJ !== "") {
        result1 = {
          JO: joNumber,
          value: colJ,
          colC: colC,
          colD: colD,
          colE: colE,
          colK: colK
        };
      }
    }
  } catch (err1) {
    Logger.log("Error searching Form Responses 1: " + err1);
  }

  // ----------------- SEARCH IN FOLD DETAILS SHEET (via Advanced Sheets API) -----------------
  // Was: SpreadsheetApp.openById(...) + createTextFinder(). TextFinder itself is fast, but
  // opening a large, multi-tab spreadsheet via SpreadsheetApp carries real overhead on its
  // own, independent of how narrow the search range is — same issue Form Responses 1 above
  // was fixed for. Switched to the same bulk-fetch-then-narrow-fetch pattern used there.
  var result2 = null;
  var SHEET2_ID = '1j6_dUObTmC479ol5FNQ-JjozhBVbQXM6ZMM5Vf96MO8';
  var SHEET2_NAME = 'Delivery';
  try {
    var colAResponse = Sheets.Spreadsheets.Values.get(SHEET2_ID, SHEET2_NAME + '!A2:A');
    var colAValues = colAResponse.values || [];

    var matchedRowIndex2 = -1;
    for (var j = 0; j < colAValues.length; j++) {
      var cellVal2 = colAValues[j][0];
      var cellStr2 = (cellVal2 !== undefined && cellVal2 !== null) ? cellVal2.toString().trim() : "";
      if (cellStr2 === target) {
        matchedRowIndex2 = j;
        break;
      }
    }

    if (matchedRowIndex2 !== -1) {
      var row2 = matchedRowIndex2 + 2; // +2 because the bulk fetch started at row 2

      // Fetch B..H for just this one matched row.
      var row2Resp = Sheets.Spreadsheets.Values.get(SHEET2_ID, SHEET2_NAME + '!B' + row2 + ':H' + row2);
      var rowVals2 = (row2Resp.values && row2Resp.values[0]) || [];

      result2 = {
        DeliveryStaff: rowVals2[0] !== undefined ? rowVals2[0] : "",       // B
        Comments: rowVals2[1] !== undefined ? rowVals2[1] : "",            // C
        DeliveryTimeStamp: rowVals2[2] !== undefined ? rowVals2[2] : "",   // D
        UniqueID: rowVals2[3] !== undefined ? rowVals2[3] : "",            // E
        Picture1: rowVals2[4] !== undefined ? rowVals2[4] : "",            // F
        Picture2: rowVals2[5] !== undefined ? rowVals2[5] : "",            // G
        Picture3: rowVals2[6] !== undefined ? rowVals2[6] : ""             // H
      };
    }
  } catch (err2) {
    Logger.log("Error searching Fold Details sheet: " + err2);
  }

  // ----------------- COMBINE RESULTS -----------------
  if (result1 || result2) {
    var combined = Object.assign({}, result1 || { JO: joNumber }, result2 || {});

    // Pull in the JO's creation date from the RecentPOS master sheet (defined
    // in the other .gs file in this project — shared scope, no import needed)
    combined.JOCreatedDate = getJOCreatedDate(joNumber);

    return ContentService
      .createTextOutput(JSON.stringify(combined))
      .setMimeType(ContentService.MimeType.JSON);
  } else {
    return ContentService
      .createTextOutput(JSON.stringify({ result: "not found" }))
      .setMimeType(ContentService.MimeType.JSON);
  }
}