//function doGet() {
//  return ContentService.createTextOutput(JSON.stringify(getJOData()))
//    .setMimeType(ContentService.MimeType.JSON);
//}

//function getJOData() {
//  const sheetId1 = '1Y8czxgFdDx3Wd5QXN85QD1LNoR-yIRUe2L0KTq0bJuc'; // Your first Google Sheet ID
//  const sheetId2 = '1j6_dUObTmC479ol5FNQ-JjozhBVbQXM6ZMM5Vf96MO8'; // Your second Google Sheet ID
//  
//  const sheet1 = SpreadsheetApp.openById(sheetId1).getSheetByName('Form Responses 1');
//  const sheet2 = SpreadsheetApp.openById(sheetId2).getSheetByName('Delivery');

//  const data1 = sheet1.getRange('B2:J' + sheet1.getLastRow()).getValues(); // Range for JO data
//  const data2 = sheet2.getRange('A2:J' + sheet2.getLastRow()).getValues(); // Range for matching data
  
//  // Sort data1 based on Column B (JO), in descending order
//  data1.sort(function(a, b) {
//    // Comparing column B (index 0) for sorting in descending order
//    return b[0] - a[0]; // Assuming JO is in Column B (index 0)
//  });
//
//  const result = {
//    rawData: data1,
//    deliveryData: data2
//  };

//  return result;
//}

