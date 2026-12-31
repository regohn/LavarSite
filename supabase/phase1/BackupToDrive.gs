/**
 * Nightly Supabase backup to Google Drive (free plan has no automatic backups).
 * One-time setup (about 3 minutes):
 *  1. script.google.com > New project, paste this file.
 *  2. Project Settings > Script properties, add:
 *       SUPABASE_URL          = https://pylswvoyjebxvdlicqms.supabase.co
 *       SUPABASE_SERVICE_KEY  = (Supabase dashboard > Project Settings > API > service_role key)
 *       BACKUP_FOLDER_ID      = (ID of an empty Drive folder, e.g. "Lavar Supabase Backups")
 *  3. Run setupNightlyTrigger() once and approve the permissions.
 * Each night it writes one JSON file per table into a dated subfolder and deletes folders older than KEEP_DAYS.
 * The service key bypasses security rules: keep it only in Script properties, never in a page or the repo.
 */
var TABLES = ['staff','customer_name_corrections','registered_gcash_numbers','pos_lines','gcash_transactions','other_online_banking',
  'gcash_multi_mapping','deliveries','pickup_requests','pickups','payments','expense_details','daily_comments','jo_notes','admin_comments',
  'admin_notes','date_unlocks','gcash_audit_jo','gcash_audit_exempt','audits','photo_adjust','attachments','fold_responses','app_settings',
  'delivery_chat_saves','delivery_compare_log'];
// every table orders by id except these (no id column)
var ORDER_COL = { delivery_chat_saves: 'uid', app_settings: 'key', staff: 'user_id' };
var KEEP_DAYS = 14;
var PAGE = 1000;

function nightlyBackup() {
  var p = PropertiesService.getScriptProperties();
  var url = p.getProperty('SUPABASE_URL'), key = p.getProperty('SUPABASE_SERVICE_KEY');
  var root = DriveApp.getFolderById(p.getProperty('BACKUP_FOLDER_ID'));
  var stamp = Utilities.formatDate(new Date(), 'Asia/Manila', 'yyyy-MM-dd');
  // a second run on the same day reuses that day's folder and replaces its files (no second folder of the same name)
  var same = root.getFoldersByName(stamp);
  var dayFolder = same.hasNext() ? same.next() : root.createFolder(stamp);
  var t0 = Date.now();
  var report = [];
  TABLES.forEach(function (t) {
    var all = [], from = 0;
    while (true) {
      var res = UrlFetchApp.fetch(url + '/rest/v1/' + t + '?select=*&order=' + (ORDER_COL[t] || 'id') + '.asc', {
        headers: sbHeaders(key, { Range: from + '-' + (from + PAGE - 1), 'Range-Unit': 'items' }),
        muteHttpExceptions: true });
      var code = res.getResponseCode();
      if (code !== 200 && code !== 206) { report.push(t + ': ERROR ' + code + ' ' + res.getContentText().slice(0, 200)); all = null; break; }
      var rows = JSON.parse(res.getContentText());
      all = all.concat(rows);
      if (rows.length < PAGE) break;
      from += PAGE;
    }
    if (all) { replaceFile(dayFolder, t + '.json', JSON.stringify(all), 'application/json'); report.push(t + ': ' + all.length + ' rows'); }
  });
  report.push('took ' + Math.round((Date.now() - t0) / 1000) + ' s');
  replaceFile(dayFolder, '_report.txt', report.join('\n'), 'text/plain');
  PropertiesService.getScriptProperties().setProperty('LAST_BACKUP', stamp + ' ' + report[report.length - 1]);
  // prune old backups
  var cutoff = new Date(Date.now() - KEEP_DAYS * 86400000);
  var it = root.getFolders();
  while (it.hasNext()) { var f = it.next(); if (f.getDateCreated() < cutoff) f.setTrashed(true); }
  if (report.some(function (r) { return r.indexOf('ERROR') >= 0; })) {
    MailApp.sendEmail(Session.getEffectiveUser().getEmail(), 'Lavar Supabase backup had errors', report.join('\n'));
  }
}

// Authorization: Bearer only for the old JWT keys (start with eyJ); the new secret keys go in apikey only
function sbHeaders(key, extra) {
  var h = { apikey: key };
  if (/^eyJ/.test(key)) h.Authorization = 'Bearer ' + key;
  for (var k in (extra || {})) h[k] = extra[k];
  return h;
}
function replaceFile(folder, name, content, mime) {
  var old = folder.getFilesByName(name);
  while (old.hasNext()) old.next().setTrashed(true);
  folder.createFile(name, content, mime);
}

function setupNightlyTrigger() {
  ScriptApp.getProjectTriggers().forEach(function (t) { if (t.getHandlerFunction() === 'nightlyBackup') ScriptApp.deleteTrigger(t); });
  ScriptApp.newTrigger('nightlyBackup').timeBased().everyDays(1).atHour(2).nearMinute(30).inTimezone('Asia/Manila').create();
}

/**
 * Restore check (nothing live is touched). In the Supabase SQL editor first run, for example:
 *   create table public.scratch_restore (like public.delivery_chat_saves including all);
 * then run restoreCheck('delivery_chat_saves', '2026-12-31', 'scratch_restore') here. It reads that day's JSON from the backup folder,
 * inserts it into the scratch table, and logs rows in the file vs rows in the scratch table. Drop the scratch table afterwards.
 */
function restoreCheck(table, stamp, scratch) {
  if (!/^scratch_/.test(scratch)) throw new Error('The target table name must start with scratch_');
  var p = PropertiesService.getScriptProperties();
  var url = p.getProperty('SUPABASE_URL'), key = p.getProperty('SUPABASE_SERVICE_KEY');
  var root = DriveApp.getFolderById(p.getProperty('BACKUP_FOLDER_ID'));
  var day = root.getFoldersByName(stamp); if (!day.hasNext()) throw new Error('No backup folder ' + stamp);
  var f = day.next().getFilesByName(table + '.json'); if (!f.hasNext()) throw new Error('No file ' + table + '.json');
  var rows = JSON.parse(f.next().getBlob().getDataAsString());
  for (var i = 0; i < rows.length; i += 500) {
    var res = UrlFetchApp.fetch(url + '/rest/v1/' + scratch, { method: 'post', contentType: 'application/json', payload: JSON.stringify(rows.slice(i, i + 500)),
      muteHttpExceptions: true, headers: sbHeaders(key, { Prefer: 'return=minimal' }) });
    if (res.getResponseCode() >= 300) throw new Error('restore failed ' + res.getResponseCode() + ' ' + res.getContentText().slice(0, 300));
  }
  var cnt = UrlFetchApp.fetch(url + '/rest/v1/' + scratch + '?select=count', { muteHttpExceptions: true, headers: sbHeaders(key) });
  Logger.log('In the backup file: ' + rows.length + ' rows. In ' + scratch + ': ' + cnt.getContentText());
}
