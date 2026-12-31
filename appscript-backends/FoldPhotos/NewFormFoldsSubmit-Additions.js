// NewFormFoldsSubmit - FOLD PHOTOS additions. Do NOT replace the whole file; 3 small edits in the live Code.gs (same style as the plastics ones):
//  (1) In doGet(e), next to the plastics line (before "const sheetId"):
//        if (e && e.parameter && e.parameter.action === 'photos') return foldPhotosList_(e);
//  (2) In doPost, just before   return ContentService.createTextOutput("Success");
//        try { foldPhotosLog_(e.parameter["JO NUMBER"], e.parameter["NAME OF FOLDER"], e.parameter["PHOTOS"]); } catch (pe) { console.error('fold photos log: ' + pe); }
//  (3) Paste everything below at the bottom of the file, then Deploy > Manage deployments > edit the existing web app > New version.
// The photo rows are written AFTER the LavarFold2 row, in try/catch, so a photo problem can never break a submit.
// FOLDPHOTOS ---------------------------------------------------------------
var FOLDPHOTOS_SS_ = "1Y8czxgFdDx3Wd5QXN85QD1LNoR-yIRUe2L0KTq0bJuc"; // LAVARFOLDDB (same sheet as PlasticsLog)
function foldPhotosLog_(jo, folder, json) {
  json = String(json || '').trim(); if (!json) return;
  var list = JSON.parse(json); if (!list || !list.length) return;
  var ss = SpreadsheetApp.openById(FOLDPHOTOS_SS_);
  var sh = ss.getSheetByName('FoldPhotos');
  var lock = LockService.getScriptLock(); lock.waitLock(20000);
  try {
    if (!sh) { sh = ss.insertSheet('FoldPhotos'); sh.appendRow(['ID', 'Logged at', 'J.O.', 'Bag', 'Photo #', 'Folder', 'Drive ID']); }
    var now = new Date();
    list.slice(0, 60).forEach(function (p) {
      var id = String(p.id || '').replace(/[^A-Za-z0-9_-]/g, ''); if (!id) return;
      sh.appendRow([Utilities.getUuid(), now, "'" + String(jo || ''), Number(p.bag) || 0, Number(p.n) || 1, String(folder || ''), id]);
    });
  } finally { lock.releaseLock(); }
}
function foldPhotosList_(e) {
  var sh = SpreadsheetApp.openById(FOLDPHOTOS_SS_).getSheetByName('FoldPhotos');
  var rows = [];
  if (sh && sh.getLastRow() > 1) {
    var start = Math.max(2, sh.getLastRow() - 1999);
    sh.getRange(start, 1, sh.getLastRow() - start + 1, 7).getValues().forEach(function (r) {
      rows.push({ at: r[1] instanceof Date ? r[1].toISOString() : String(r[1]), jo: String(r[2]), bag: Number(r[3]) || 0, n: Number(r[4]) || 1, folder: String(r[5]), id: String(r[6]) });
    });
  }
  return ContentService.createTextOutput(JSON.stringify({ ok: true, rows: rows })).setMimeType(ContentService.MimeType.JSON);
}
