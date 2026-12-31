// FoldFormSearchPickups - ADD this as a new file (FoldPhotos.gs). Nothing existing is replaced.
// Saves one fold photo to Drive: "Fold photos" folder > one subfolder per month (yyyy-MM). Nothing is ever deleted.
// First run asks for Drive permission (the script needs the Drive scope); run saveFoldPhotoAuthTest() once from the editor to approve.
var FOLD_PHOTOS_ROOT_ = 'Fold photos';
function foldPhotosFolder_(sub) {
  var it = DriveApp.getFoldersByName(FOLD_PHOTOS_ROOT_);
  var root = it.hasNext() ? it.next() : DriveApp.createFolder(FOLD_PHOTOS_ROOT_);
  var s = root.getFoldersByName(sub);
  return s.hasNext() ? s.next() : root.createFolder(sub);
}
function saveFoldPhoto(dataUrl, jo, bag, n) {
  try {
    var m = /^data:(image\/[a-z0-9.+-]+);base64,(.+)$/i.exec(String(dataUrl || ''));
    if (!m) return { ok: false, error: 'bad data' };
    var jo2 = String(jo || '').replace(/[^A-Za-z0-9_-]/g, '') || 'noJO';
    var tz = Session.getScriptTimeZone();
    var folder = foldPhotosFolder_(Utilities.formatDate(new Date(), tz, 'yyyy-MM'));
    var name = 'JO ' + jo2 + ' - bag ' + (parseInt(bag, 10) || 0) + ' - photo ' + (parseInt(n, 10) || 1) +
      ' - ' + Utilities.formatDate(new Date(), tz, 'yyyyMMdd-HHmmss') + '.jpg';
    var blob = Utilities.newBlob(Utilities.base64Decode(m[2]), 'image/jpeg', name);
    var f = folder.createFile(blob);
    f.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW); // everyone can see the photos
    return { ok: true, id: f.getId() };
  } catch (err) {
    return { ok: false, error: String(err) };
  }
}
function saveFoldPhotoAuthTest() { foldPhotosFolder_(Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyy-MM')); }
