
var sheetName = 'Pickup'
var uploadFolderID = '1eBMc3Al9Emtc3LWvuA5-2HrHK25hIZLl'  // Replace with your Drive folder ID

var scriptProp = PropertiesService.getScriptProperties()

function intialSetup () {
  var activeSpreadsheet = SpreadsheetApp.getActiveSpreadsheet()
  scriptProp.setProperty('key', '1j6_dUObTmC479ol5FNQ-JjozhBVbQXM6ZMM5Vf96MO8')
}


function doPost(e) {
  var lock = LockService.getScriptLock();
  lock.tryLock(10000); //

   


   

  try {
    var doc = SpreadsheetApp.openById(scriptProp.getProperty("key"));
    var sheet = doc.getSheetByName(sheetName); //
    var headers = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0]; //
    var nextRow = sheet.getLastRow() + 1;

    // --- NEW: Detect if data is JSON (Queue) or Form (Old way) ---
    var data;
    if (e.postData && e.postData.contents) {
      data = JSON.parse(e.postData.contents); // Handle the background queue data
    } else {
      data = e.parameter; // Fallback for old style
    }

    var uid = 'UID-' + new Date().toISOString().replace(/[:.]/g, '-') + '-' + Math.floor(Math.random() * 10000); //
    
    var newRow = headers.map(function(header) {
      if (header === "timestamp") return new Date();
      if (header === "unique_id") return uid;
      return data[header] || ""; // Insert data from the object
    });

    // Handle media uploads
    const mediaFields = ['media', 'media2', 'media3'];
    mediaFields.forEach(function(field) {
      if (data[field]) {
        const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
        const fileName = `Lavar_Delivery_${field}_${timestamp}.jpg`;

        const mediaBlob = Utilities.newBlob(
          Utilities.base64Decode(data[field]), //
          MimeType.JPEG,
          fileName
        );

        const folder = DriveApp.getFolderById(uploadFolderID); //
        const file = folder.createFile(mediaBlob);
        const fileUrl = file.getUrl();

        const mediaColumnIndex = headers.indexOf(field);
        if (mediaColumnIndex > -1) {
          newRow[mediaColumnIndex] = fileUrl;
        }
      }
    });

    sheet.getRange(nextRow, 1, 1, newRow.length).setValues([newRow]); //
    return ContentService.createTextOutput(JSON.stringify({ result: "success", unique_id: uid }))
                         .setMimeType(ContentService.MimeType.JSON); //

  } catch (error) {
    return ContentService.createTextOutput(JSON.stringify({ result: "error", error: error.message }))
                         .setMimeType(ContentService.MimeType.JSON);
  } finally {
    lock.releaseLock(); //
  }
}

