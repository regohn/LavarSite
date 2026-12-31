/**
 * PAYMENT INBOX  (chat-style upload page: paymentinbox.html)
 *
 * Staff log in with a username and password, upload GCash / bank screenshots with a JO# as a message,
 * the server reads them in the background (same Gemini reader as delivery.html),
 * runs the same checks, then the staff member confirms before anything is saved
 * to the Delivery tab.
 *
 * Everything is routed from doPost() in delivery.js via paymentInboxPost_(e)
 * (any action that starts with "inbox"). Nothing here touches the existing flows.
 *
 * Sheets (in the spreadsheet whose id is Script Property "key" = LavarSiteDb2_Pickup),
 * all created automatically by inboxSetup():
 *   StaffPins     Username | Password (plain text) | old PIN hash (ignored) | Active | UserType
 *   PaymentChats  one row per chat (one chat per JO)
 *   PaymentInbox  one row per chat message (staff uploads and system replies)
 *
 * ONE-TIME SETUP (Willmar): run inboxSetup() once from the Apps Script editor and accept
 * the permission prompt. Then type usernames + passwords in the StaffPins tab.
 */

var PI_TAB_DELIVERY = 'Delivery';
var PI_PARENT_FOLDER = '1L_Me8mQr0M6qNje1OkLgd8mx5FRrYpyr';   // same Drive folder delivery.html uses
var PI_TAB_PINS = 'StaffPins';
var PI_TAB_CHATS = 'PaymentChats';
var PI_TAB_MSGS = 'PaymentInbox';
var PI_PIN_HEADERS = ['Username', 'Password', 'Old PIN hash (not used, delete)', 'Active', 'UserType'];   // UserType: staff (default) or admin (can open the Master view)
var PI_CHAT_HEADERS = ['ChatID', 'JOs', 'Customer', 'StartedBy', 'StartedAt', 'LastActivity', 'Status', 'LastText', 'DeletedAt', 'DeletedBy'];
var PI_MAX_PICTURES = 3;      // per upload; the 1st picture is always the payment screenshot (the only one the AI reads)
var PI_DELETE_MINUTES = 30;   // a chat can be deleted by the person who started it for this long, if nothing in it has been saved yet
var PI_MSG_HEADERS = ['MsgID', 'ChatID', 'Time', 'Sender', 'Kind', 'Text', 'JOs', 'Note', 'PictureIDs', 'Status',
  'Attempts', 'LastError', 'AIRead', 'Flags', 'Payments', 'ConfirmedBy', 'ConfirmedAt', 'DeliveryUID', 'ReviewNote', 'Customer', 'ServiceType', 'PaymentType', 'FileHash', 'AdminComments', 'ExtraJOs', 'AdminConfirmedBy', 'AdminConfirmedAt'];
var PI_SERVICE_TYPES = ['Delivery', 'In-Shop Pickup'];   // same values delivery.html writes; chosen per upload
// Payment type chosen on every upload. Label shown on the page -> value written to the Delivery tab (same values delivery.html uses).
var PI_PAY_TYPES = { 'Cash': 'Cash', 'G-Cash': 'G-Cash', 'Unpaid': 'Unpaid', 'Other Online Payment': 'Other Online Banking' };
function piPayLabel_(stored) { for (var k in PI_PAY_TYPES) if (PI_PAY_TYPES[k] === stored) return k; return String(stored || ''); }
function piNeedsScreenshot_(stored) { return stored === 'G-Cash' || stored === 'Other Online Banking' || stored === 'Auto'; }   // 'Auto' = an older page that did not send a payment type: the type is taken from the screenshot
var PI_TOOL_NAME = 'Delivery Upload Tool';              // written to the Delivery tab's "Tool Name" column

var PI_SESSION_SECONDS = 1800;            // 30 minutes, renewed by every request (inactivity timeout)
var PI_AMOUNT_HARD_LIMIT = 20;            // pesos; above this a mismatch needs review
var PI_AMOUNT_SOFT_LIMIT = 0.01;          // pesos; above this a mismatch is flagged
var PI_DATE_GRACE_MS = 24 * 60 * 60 * 1000;
var PI_OLD_RECEIPT_DAYS = 90;
var PI_MAX_ATTEMPTS = 3;
var PI_LOOKUP_URL = 'https://script.google.com/macros/s/AKfycbzYOoeDKxGOTHq9Vd4XB-8a5y46EWrclxOcou7zpt_AfQ7xzJKk9MEtowneh4EXwLk5/exec';

// ------------------------------------------------------------------
//  Router
// ------------------------------------------------------------------
function paymentInboxPost_(e) {
  var p = e.parameter || {};
  var action = p.action;
  try {
    if (action === 'inboxLogin') return piJson_(piLogin_(p));
    if (action === 'inboxLoginNames') return piJson_(piLoginNames_());
    if (action === 'inboxFoldLock') return piJson_(piFoldLock_());
    if (action === 'inboxDmAssociate') return piJson_(dmAssociateWeb_(p));
    if (action === 'inboxPing') return piJson_({ result: 'success' });
    if (action === 'inboxAdminDecision') return piJson_(piAdminDecision_(p));
    if (action === 'inboxAdminList') return piJson_(piAdminList_(p));
    if (action === 'appReadPayment') return piJson_(piAppAliases_(piAppReadPayment_(p)));
    if (action === 'appSavePayment') return piJson_(piAppAliases_(piAppReadPayment_(p, true)));
    if (action === 'appDeliveryFor') return piJson_(piAppDeliveryFor_(p));
    if (action === 'appMaster') return piJson_(piAppMaster_(p));
    if (action === 'appPushJos') return piJson_(piAppPushJos_(p));
    if (action === 'appAssociationsSince') return piJson_(piAppAssocSince_(p));
    if (action === 'appAssociationsFor') return piJson_(piAppAssocFor_(p));
    if (action === 'appAssociationsAck') return piJson_(piAppAssocAck_(p));
    if (action === 'appPaymentsPending') return piJson_(piAppPaymentsPending_(p));
    if (action === 'appAdminConfirm') return piJson_(piAppAdminConfirm_(p));

    var sess = piSession_(p.token);
    if (!sess) return piJson_({ result: 'auth', error: 'Session expired. Please log in again.' });

    if (action === 'inboxLogout') { CacheService.getScriptCache().remove('pi_sess_' + p.token); return piJson_({ result: 'success' }); }
    if (action === 'inboxKick') { piRunQueue_(true); return piJson_({ result: 'success' }); }
    if (action === 'inboxUndoConfirm') return piJson_(piUndoConfirm_(p, sess));
    if (action === 'inboxKickSaves') { piRunQueuedSaves(); return piJson_({ result: 'success' }); }      // the page starts the waiting Delivery writes at once, no waiting for Google's timer
    if (action === 'inboxMaster') return piJson_(piMaster_(p, sess));
    if (action === 'inboxRefVerify') return piJson_(piRefVerify_(p, sess));
    if (action === 'inboxAssocList') return piJson_(piAssocList_(p, sess));
    if (action === 'inboxAssocSave') return piJson_(piAssocSave_(p, sess));
    if (action === 'inboxJoInfo') return piJson_(piJoInfo_(p));
    if (action === 'inboxUpload') return piJson_(piUpload_(p, sess));
    if (action === 'inboxFeed') return piJson_(piFeed_(p, sess));
    if (action === 'inboxEdit') return piJson_(piEdit_(p, sess));
    if (action === 'inboxDeleteUpload') return piJson_(piDeleteUpload_(p, sess));
    if (action === 'inboxAssocPreList') return piJson_(piAssocPreList_(p, sess));
    if (action === 'inboxAssocPreSave') return piJson_(piAssocPreSave_(p, sess));
    if (action === 'inboxRecheck') return piJson_(piRecheck_(p, sess));
    if (action === 'inboxAdminReviewInfo') return piJson_(piAdminReviewInfo_(p, sess));
    if (action === 'inboxAdminReview') return piJson_(piAdminReview_(p, sess));
    if (action === 'inboxCounts') return piJson_(piCounts_(sess, p));
    if (action === 'inboxMasterHistory') return piJson_(piMasterHistory_(p, sess));
    if (action === 'inboxAdminComment') return piJson_(piAdminComment_(p, sess));
    if (action === 'inboxDeletePicture') return piJson_(piDeletePicture_(p, sess));
    if (action === 'inboxDeleteChat') return piJson_(piDeleteChat_(p, sess));
    if (action === 'inboxChats') return piJson_(piChats_(p, sess));
    if (action === 'inboxMessages') return piJson_(piMessages_(p, sess));
    if (action === 'inboxDeliveryFind') return piJson_(dmEditFind_(p, sess));
    if (action === 'inboxDeliveryEdit') return piJson_(dmEditSave_(p, sess));
    if (action === 'inboxDeliveryHistory') return piJson_(dmEditHistory_(p, sess));
    if (action === 'inboxConfirm') return piJson_(piConfirm_(p, sess));
    if (action === 'inboxPicture') return piJson_(piPicture_(p, sess));
    return piJson_({ result: 'error', error: 'Unknown inbox action: ' + action });
  } catch (err) {
    Logger.log('paymentInboxPost_ error: ' + (err.stack || err));
    return piJson_({ result: 'error', error: String(err.message || err) });
  }
}

function piJson_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

// ------------------------------------------------------------------
//  One-time setup
// ------------------------------------------------------------------
function inboxSetup() {
  piSheet_(PI_TAB_PINS, PI_PIN_HEADERS);
  piSheet_(PI_TAB_CHATS, PI_CHAT_HEADERS);
  piSheet_(PI_TAB_MSGS, PI_MSG_HEADERS);
  piGetUploadFolder_();
  piAdminSecret_(true);
  // Safety net: every 15 minutes pick up anything that is waiting or stuck.
  var has = ScriptApp.getProjectTriggers().some(function (t) { return t.getHandlerFunction() === 'processInboxSafety'; });
  if (!has) ScriptApp.newTrigger('processInboxSafety').timeBased().everyMinutes(15).create();
  var hasDaily = ScriptApp.getProjectTriggers().some(function (t) { return t.getHandlerFunction() === 'inboxDailyEmail'; });
  if (!hasDaily) ScriptApp.newTrigger('inboxDailyEmail').timeBased().atHour(21).everyDays(1).inTimezone('Asia/Manila').create();
  Logger.log('Payment Inbox is ready. Add usernames + passwords in the StaffPins tab (columns A and B).');
}

function piSs_() {
  return SpreadsheetApp.openById(PropertiesService.getScriptProperties().getProperty('key'));
}

function piSheet_(name, headers) {
  var ss = piSs_();
  var sh = ss.getSheetByName(name);
  if (!sh) {
    sh = ss.insertSheet(name);
    sh.getRange(1, 1, 1, headers.length).setValues([headers]).setFontWeight('bold');
    sh.setFrozenRows(1);
    if (name === PI_TAB_MSGS) sh.getRange('A:A').setNumberFormat('@');
    if (name === PI_TAB_PINS) sh.getRange('B:B').setNumberFormat('@');
  } else if (sh.getLastColumn() < headers.length) {
    // columns added by a newer version: write their headers once
    sh.getRange(1, sh.getLastColumn() + 1, 1, headers.length - sh.getLastColumn())
      .setValues([headers.slice(sh.getLastColumn())]).setFontWeight('bold');
  }
  return sh;
}

function piGetUploadFolder_() {
  var props = PropertiesService.getScriptProperties();
  var id = props.getProperty('PI_UPLOAD_FOLDER');
  if (id) { try { return DriveApp.getFolderById(id); } catch (e) { /* recreate */ } }
  var parent = DriveApp.getFolderById(PI_PARENT_FOLDER);
  var f = parent.createFolder('Payment Inbox uploads');
  props.setProperty('PI_UPLOAD_FOLDER', f.getId());
  return f;
}

// ------------------------------------------------------------------
//  PIN login + sessions
// ------------------------------------------------------------------
function piHash_(pin, name) {
  var salt = PropertiesService.getScriptProperties().getProperty('PI_SALT');
  if (!salt) { salt = Utilities.getUuid(); PropertiesService.getScriptProperties().setProperty('PI_SALT', salt); }
  var raw = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, salt + '|' + String(name).toLowerCase() + '|' + String(pin), Utilities.Charset.UTF_8);
  return raw.map(function (b) { return ('0' + (b & 0xff).toString(16)).slice(-2); }).join('');
}

/** Column headers of the StaffPins tab follow the current layout (A username, B password in plain text, E user type). */
function piLoginHeaders_() {
  var sh = piSheet_(PI_TAB_PINS, PI_PIN_HEADERS);
  var cur = sh.getRange(1, 1, 1, PI_PIN_HEADERS.length).getValues()[0];
  if (cur.join('|') !== PI_PIN_HEADERS.join('|')) sh.getRange(1, 1, 1, PI_PIN_HEADERS.length).setValues([PI_PIN_HEADERS]).setFontWeight('bold');
  sh.getRange('B:B').setNumberFormat('@');
  return sh;
}

/** The unique usernames for the login dropdown (active, with a password set). Names only. */
function piLoginNames_() {
  var sh = piLoginHeaders_();
  var last = sh.getLastRow();
  var names = [];
  if (last >= 2) {
    sh.getRange(2, 1, last - 1, 4).getValues().forEach(function (r) {
      var n = String(r[0] || '').trim();
      var hasPw = String(r[1] === undefined ? '' : r[1]) !== '' || String(r[2] || '').trim() !== '';   // an old PIN hash still counts until a password is typed
      if (n && hasPw && String(r[3] || '').trim().toLowerCase() !== 'no' && names.indexOf(n) < 0) names.push(n);
    });
  }
  names.sort(function (a, b) { return a.toLowerCase() < b.toLowerCase() ? -1 : 1; });
  return { result: 'success', names: names };
}

function piLogin_(p) {
  var cache = CacheService.getScriptCache();
  var dev = String(p.deviceId || 'unknown').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40);
  var failKey = 'pi_fail_' + dev;
  var fails = parseInt(cache.get(failKey) || '0', 10);
  if (fails >= 5) return { result: 'locked', error: 'Too many wrong tries. Try again in 10 minutes.' };

  var username = String(p.username || '').trim();
  var password = String(p.password === undefined ? '' : p.password);
  var legacyPin = String(p.pin || '').trim();            // an older cached page that still sends only a PIN
  if (!legacyPin && (!username || !password)) return { result: 'error', error: 'Choose your name and type your password.' };
  var userKey = 'pi_ufail_' + username.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 40);
  if (username && parseInt(cache.get(userKey) || '0', 10) >= 10) return { result: 'locked', error: 'Too many wrong tries for this name. Try again in 10 minutes.' };

  var sh = piLoginHeaders_();
  var last = sh.getLastRow();
  var name = null, userType = 'staff';
  if (last >= 2) {
    var vals = sh.getRange(2, 1, last - 1, 5).getValues();
    for (var i = 0; i < vals.length; i++) {
      var n = String(vals[i][0] || '').trim();
      var pw = String(vals[i][1] === undefined ? '' : vals[i][1]);
      var h = String(vals[i][2] || '').trim();
      var active = String(vals[i][3] || '').trim().toLowerCase();
      if (!n || active === 'no') continue;
      var ok = false;
      if (username) ok = n === username && pw !== '' && pw === password;
      else ok = pw === '' && h !== '' && h === piHash_(legacyPin, n);           // legacy: only for people who have no password yet
      if (ok) { name = n; userType = piUserType_(vals[i][4]); break; }
    }
  }
  if (!name) {
    cache.put(failKey, String(fails + 1), 600);
    if (username) cache.put(userKey, String(parseInt(cache.get(userKey) || '0', 10) + 1), 600);
    return { result: 'error', error: username ? 'Wrong name or password.' : 'This page is out of date. Reload it and log in with your name and password.' };
  }
  cache.remove(failKey);
  var token = Utilities.getUuid().replace(/-/g, '') + Utilities.getUuid().replace(/-/g, '');
  cache.put('pi_sess_' + token, JSON.stringify({ name: name, userType: userType, at: new Date().getTime() }), PI_SESSION_SECONDS);
  return { result: 'success', token: token, name: name, userType: userType, expiresInSeconds: PI_SESSION_SECONDS };
}

function piUserType_(v) { return String(v || '').trim().toLowerCase() === 'admin' ? 'admin' : 'staff'; }

/** MASTER VIEW (admin only): every upload from every staff member, one row per upload, with who did it and their user type. Read only. */
function piMaster_(p, sess) {
  if (sess.userType !== 'admin') return { result: 'error', error: 'Admins only.' };
  var types = {};
  var pins = piReadAll_(PI_TAB_PINS, PI_PIN_HEADERS).rows;
  pins.forEach(function (r) { var n = String(r.Username || r.Name || '').trim(); if (n) types[n] = piUserType_(r.UserType); });
  var chats = {};
  piReadAll_(PI_TAB_CHATS, PI_CHAT_HEADERS).rows.forEach(function (c) { chats[String(c.ChatID)] = c; });
  var rows = [];
  var sbWait = piSbWaitingInfo_().waiting;            // saves in Supabase that are not in the Delivery tab yet
  var diag = { msgRows: 0, uploads: 0, noChat: 0, deleted: 0, chats: Object.keys(chats).length };
  piReadAll_(PI_TAB_MSGS, PI_MSG_HEADERS).rows.forEach(function (m) {
    diag.msgRows++;
    if (m.Kind !== 'upload') return;
    diag.uploads++;
    if (m.Status === 'Deleted') { diag.deleted++; return; }
    var c = chats[String(m.ChatID)];
    if (!c) { diag.noChat++; return; }
    if (String(c.Status) === 'Deleted') { diag.deleted++; return; }
    var pay = null;
    try { var arr = m.Payments ? JSON.parse(m.Payments) : []; pay = arr[0] || null; } catch (e) { /* ignore */ }
    var who = String(m.Sender || '');
    rows.push({ msgId: m.MsgID, chatId: m.ChatID, time: piIso_(m.Time), uploader: who, userType: types[who] || 'staff',
      jos: String(m.JOs), customer: String(m.Customer || c.Customer || ''), ref: pay ? String(pay.ref || '') : '',
      amount: pay && pay.amount !== undefined && pay.amount !== '' ? Number(pay.amount) : null, paymentType: String(m.PaymentType || (pay ? pay.paymentType : '') || ''), paymentTypeLabel: piPayLabel_(String(m.PaymentType || (pay ? pay.paymentType : '') || '')),
      serviceType: String(m.ServiceType || ''), status: String(m.Status || ''), confirmedBy: String(m.ConfirmedBy || ''), note: String(m.Note || ''), sheetWait: !!sbWait[String(m.MsgID)],
      pictureIds: m.PictureIDs ? String(m.PictureIDs).split(',') : [] });
  });
  rows.sort(function (a, b) { return a.time < b.time ? 1 : -1; });
  var staff = Object.keys(types).sort();
  return { result: 'success', me: sess.name, staff: staff, rows: rows.slice(0, 2000), diag: diag };
}

function piSession_(token) {
  if (!token) return null;
  var cache = CacheService.getScriptCache();
  var raw = cache.get('pi_sess_' + token);
  if (!raw) return null;
  cache.put('pi_sess_' + token, raw, PI_SESSION_SECONDS);   // renew: 30 minutes of inactivity
  return JSON.parse(raw);
}

// ------------------------------------------------------------------
//  Sheet helpers
// ------------------------------------------------------------------
function piReadAll_(name, headers) {
  var sh = piSheet_(name, headers);
  var last = sh.getLastRow();
  var rows = [];
  if (last >= 2) {
    var vals = sh.getRange(2, 1, last - 1, headers.length).getValues();
    for (var i = 0; i < vals.length; i++) {
      var o = { _row: i + 2 };
      for (var c = 0; c < headers.length; c++) o[headers[c]] = vals[i][c];
      rows.push(o);
    }
  }
  return { sheet: sh, rows: rows };
}

/** A list of numbers such as "50140,31606,31380": Sheets would read it as ONE number (thousands separators) and lose the digits. Such cells are stored as text. */
function piIsNumList_(v) { return typeof v === 'string' && /^[0-9]+(\s*,\s*[0-9]+)+$/.test(v); }

function piWriteRow_(sh, headers, rowNum, obj) {
  var arr = headers.map(function (h) { return obj[h] === undefined ? '' : obj[h]; });
  arr.forEach(function (v, i) { if (piIsNumList_(v)) sh.getRange(rowNum, i + 1).setNumberFormat('@'); });
  sh.getRange(rowNum, 1, 1, headers.length).setValues([arr]);
}

function piUpdateCells_(sh, headers, rowNum, patch) {
  for (var k in patch) {
    var idx = headers.indexOf(k);
    if (idx > -1) { var cell = sh.getRange(rowNum, idx + 1); if (piIsNumList_(patch[k])) cell.setNumberFormat('@'); cell.setValue(patch[k]); }
  }
}

var PI_TIMES = {};          // stage timings (ms) of the current shop app call, returned as timingsMs
function piTime_(name, fn) { var t = Date.now(); try { return fn(); } finally { PI_TIMES[name] = (PI_TIMES[name] || 0) + (Date.now() - t); } }
var PI_PRE_READ = null;     // set only inside appSavePayment: the shop app already read the screenshot, so Gemini is skipped
var PI_APP_CALL = false;    // true only inside appReadPayment (the shop app call, key checked)
var PI_LOCK_HELD = false;   // true while this execution already holds the script lock (every web request / trigger run is its own execution)

/** Adds a row at the bottom of PaymentInbox. Takes the script lock for just that moment unless this execution already holds it. */
function piAppendMsg_(obj) {
  var lock = null;
  if (!PI_LOCK_HELD) { lock = LockService.getScriptLock(); lock.waitLock(20000); }
  try {
    var sh = piSheet_(PI_TAB_MSGS, PI_MSG_HEADERS);
    var row = sh.getLastRow() + 1;
    piWriteRow_(sh, PI_MSG_HEADERS, row, obj);
    return row;
  } finally {
    if (lock) lock.releaseLock();
  }
}

function piNowIso_() { return Utilities.formatDate(new Date(), 'Asia/Manila', "yyyy-MM-dd'T'HH:mm:ssXXX"); }

/** A real JO number: 4-7 digits, no leading zero (rules out stray cells like 5, 44 or a 13-digit payment ref). */
function piIsJo_(t) { return /^[1-9][0-9]{3,6}$/.test(String(t)); }

/** An ExtraJOs cell that Sheets turned into a number (e.g. 5.0140316063138e+44) lost its digits: restore the list from the chat's last "associated JO ..." system line. */
function piHealExtraJos_(sh, m) {
  var v = m.ExtraJOs;
  if (!(typeof v === 'number' || /^[0-9.]+e\+[0-9]+$/i.test(String(v || '').trim()))) return;
  var list = '';
  piReadAll_(PI_TAB_MSGS, PI_MSG_HEADERS).rows.forEach(function (r) {
    if (String(r.ChatID) !== String(m.ChatID) || r.Kind !== 'system') return;
    var mt = String(r.Text || '').match(/associated JO ([0-9, ]+?) with this payment/);
    if (mt) list = piParseJos_(mt[1]).join(',');
  });
  piUpdateCells_(sh, PI_MSG_HEADERS, m._row, { ExtraJOs: list });
  m.ExtraJOs = list;
  Logger.log('piHealExtraJos_ ' + m.MsgID + ' -> ' + list);
}

function piParseJos_(s) {
  var seen = {}, out = [];
  String(s || '').split(/[^0-9]+/).forEach(function (t) {
    if (t && !seen[t]) { seen[t] = true; out.push(t); }
  });
  return out;
}

function piNewId_(prefix) {
  return prefix + Utilities.formatDate(new Date(), 'Asia/Manila', 'yyMMddHHmmss') + Math.floor(Math.random() * 9000 + 1000);
}

function piFindChatForJos_(jos, chats) {
  for (var i = 0; i < chats.length; i++) {
    if (String(chats[i].Status) === 'Deleted') continue;
    var cj = piParseJos_(chats[i].JOs);
    for (var j = 0; j < jos.length; j++) if (cj.indexOf(jos[j]) > -1) return chats[i];
  }
  return null;
}

// ------------------------------------------------------------------
//  Upload (fast: saves pictures + one row, no AI)
// ------------------------------------------------------------------
// ------------------------------------------------------------------
//  Fold lock: the shop app publishes "TOO MANY UNLOGGED JOs" while the fold backlog is too big.
//  New uploads are refused while it is on (uploads already in the chat still finish). Unreachable or stale (older than 30 min) = unlocked.
// ------------------------------------------------------------------
var PI_FOLDLOCK_URL = 'https://script.google.com/macros/s/AKfycbxJRJ89v5jwsUgqKYHaYvHfTf57Sfj0tNI6Lb1ixw1QE3Qm2GF6k194BVMA0e-x3UjB/exec?action=foldLock';

function piFoldLock_() {
  var cache = CacheService.getScriptCache();
  var hit = cache.get('pi_foldlock');
  if (hit) { try { return JSON.parse(hit); } catch (e) { /* refetch */ } }
  var out = { result: 'success', locked: false, reasons: [] };
  try {
    var r = UrlFetchApp.fetch(PI_FOLDLOCK_URL, { muteHttpExceptions: true, followRedirects: true });
    var d = JSON.parse(r.getContentText());
    var age = d.at ? (Date.now() - new Date(d.at).getTime()) : 0;
    var stale = d.stale === true || (age > 30 * 60 * 1000);
    if (d && d.locked === true && !stale) { out.locked = true; out.reasons = (d.reasons || []).map(String).slice(0, 6); }
    if (d && !stale && d.stock && d.stock.length) out.stock = d.stock.slice(0, 8).map(function (x) { return { name: String(x.name || ''), stock: Number(x.stock), low: Number(x.low) || 0 }; });      // shop app stock (plastics) shown on the pages
  } catch (e) { Logger.log('foldLock check failed (treated as unlocked): ' + e); }
  cache.put('pi_foldlock', JSON.stringify(out), 90);
  return out;
}

function piUpload_(p, sess) {
  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  PI_LOCK_HELD = true;
  try {
    var uploadId = String(p.uploadId || '').replace(/[^A-Za-z0-9_-]/g, '');
    if (!uploadId) return { result: 'error', error: 'Missing upload id.' };

    var msgs = PI_APP_CALL ? { rows: [] } : piReadAll_(PI_TAB_MSGS, PI_MSG_HEADERS);     // the shop app call always makes a new id: no need to read every message
    for (var i = 0; i < msgs.rows.length; i++) {
      if (String(msgs.rows[i].MsgID) === uploadId) {     // retry of an upload we already have
        return { result: 'success', uploadId: uploadId, chatId: msgs.rows[i].ChatID, duplicate: true };
      }
    }

    var fl = PI_APP_CALL ? { locked: false } : piFoldLock_();      // the shop app has its own fold lock
    if (fl.locked) return { result: 'error', locked: true, reasons: fl.reasons, error: 'TOO MANY UNLOGGED JOs. New uploads are locked until the unfolded JOs are logged.' + (fl.reasons.length ? ' ' + fl.reasons.join(' ') : '') };

    var jos = piParseJos_(p.jos);
    var note = String(p.note || '').trim();
    var nfiles = parseInt(p.nfiles || '0', 10);
    if (!jos.length) return { result: 'error', error: 'Type the JO# first.' };
    var serviceType = PI_SERVICE_TYPES.indexOf(String(p.serviceType || '')) > -1 ? String(p.serviceType) : '';
    if (!serviceType) return { result: 'error', error: 'Choose Delivery or In-Shop Pickup first.' };
    var payType = (p.paymentType === undefined && nfiles > 0) ? 'Auto' : (PI_PAY_TYPES[String(p.paymentType || '')] || '');
    if (!payType) return { result: 'error', error: 'Choose a payment type first (Cash, G-Cash, Unpaid or Other Online Payment).' };
    if (piNeedsScreenshot_(payType) && !nfiles) return { result: 'error', error: 'Add the payment screenshot first.' };
    if (nfiles > PI_MAX_PICTURES) return { result: 'error', error: 'You can add up to ' + PI_MAX_PICTURES + ' pictures. The 1st one must be the payment screenshot.' };

    var missing = PI_APP_CALL ? [] : piMissingJos_(jos);       // the read below reports an unknown JO anyway
    if (missing.length) return { result: 'notfound', error: 'JO# Not Found (' + missing.join(', ') + ')' };

    var chats = piReadAll_(PI_TAB_CHATS, PI_CHAT_HEADERS);
    var existing = piFindChatForJos_(jos, chats.rows);
    var givenChat = String(p.chatId || '');
    var now = piNowIso_();

    // Staff only see their own chats. If someone else already has a chat for this JO, nothing is saved.
    if (existing && String(existing.StartedBy) !== String(sess.name)) {
      piAppendMsg_({
        MsgID: piNewId_('S'), ChatID: existing.ChatID, Time: now, Sender: 'System', Kind: 'system',
        Text: sess.name + ' tried to upload for JO ' + jos.join(', ') + ' in a new chat. Nothing was saved. Please continue here, or ask the admin.',
        JOs: jos.join(',')
      });
      piUpdateCells_(chats.sheet, PI_CHAT_HEADERS, existing._row, { LastActivity: now });
      return { result: 'blocked',
        message: 'JO ' + jos.join(', ') + ' already has an upload chat started by ' + existing.StartedBy + '. Ask ' + existing.StartedBy + ' to continue it, or ask the admin.' };
    }

    // Rule: one chat per JO. If the JO already has a chat (the staff member's own), the upload goes into that chat
    // and the chat says so.
    var moved = false;
    if (existing && givenChat !== String(existing.ChatID)) {
      moved = true;
      piAppendMsg_({
        MsgID: piNewId_('S'), ChatID: existing.ChatID, Time: now, Sender: 'System', Kind: 'system',
        Text: 'JO ' + jos.join(', ') + ' already has this chat, so the new upload was added here.',
        JOs: jos.join(',')
      });
    }

    var chatId, chatRow;
    if (existing) { chatId = existing.ChatID; chatRow = existing._row; }
    else {
      chatId = piNewId_('C');
      chatRow = chats.sheet.getLastRow() + 1;
      piWriteRow_(chats.sheet, PI_CHAT_HEADERS, chatRow, {
        ChatID: chatId, JOs: jos.join(','), Customer: '', StartedBy: sess.name, StartedAt: now, LastActivity: now, Status: 'Queued', LastText: ''
      });
    }

    // The same first picture already sent in this chat (a double tap, or a retry with a new id) is not saved twice.
    var fileHash = '';
    if (nfiles && p.f0) {
      try { fileHash = Utilities.base64Encode(Utilities.computeDigest(Utilities.DigestAlgorithm.MD5, Utilities.base64Decode(p.f0))); } catch (eh) { fileHash = ''; }
      if (fileHash) {
        for (var hi = 0; hi < msgs.rows.length; hi++) {
          var hm = msgs.rows[hi];
          if (hm.Kind === 'upload' && String(hm.FileHash) === fileHash && String(hm.Status) !== 'Deleted' && String(hm.Sender) === String(sess.name)) {
            return { result: 'success', uploadId: String(hm.MsgID), chatId: hm.ChatID, duplicate: true };
          }
        }
      }
    }
    var folder = piGetUploadFolder_();
    var ids = [];
    for (var n = 0; n < nfiles; n++) {
      var b64 = p['f' + n];
      var mime = String(p['m' + n] || 'image/jpeg');
      if (!b64) continue;
      if (['image/jpeg', 'image/png', 'image/webp', 'application/pdf'].indexOf(mime) === -1) mime = 'image/jpeg';
      var ext = mime === 'application/pdf' ? 'pdf' : (mime === 'image/png' ? 'png' : (mime === 'image/webp' ? 'webp' : 'jpg'));
      var blob = Utilities.newBlob(Utilities.base64Decode(b64), mime, 'PI_' + jos[0] + '_' + uploadId + '_' + (n + 1) + '.' + ext);
      ids.push(folder.createFile(blob).getId());
    }
    if (nfiles && !ids.length) return { result: 'error', error: 'The pictures did not arrive. Please try again.' };

    piAppendMsg_({
      MsgID: uploadId, ChatID: chatId, Time: now, Sender: sess.name, Kind: 'upload',
      Text: note, JOs: jos.join(','), Note: note, PictureIDs: ids.join(','), Status: 'Queued', Attempts: 0, ServiceType: serviceType, PaymentType: payType, FileHash: fileHash
    });
    piUpdateCells_(chats.sheet, PI_CHAT_HEADERS, chatRow, { LastActivity: now, Status: 'Queued', LastText: 'Waiting to be read' });
    piScheduleRun_(60);
    return { result: 'success', uploadId: uploadId, chatId: chatId, moved: moved };
  } finally {
    PI_LOCK_HELD = false;
    lock.releaseLock();
  }
}

/** Customer name (and JO total) for the JO#s typed in the page, so the staff member sees who it is before sending. */
/** JO#s that are definitely not in the Combined list (a lookup that fails for any other reason lets the upload through). */
function piMissingJos_(jos) {
  var out = [];
  jos.forEach(function (jo) {
    try { if (!piJoBasic_(jo)) out.push(jo); } catch (e) { Logger.log('piMissingJos_ ' + jo + ': ' + e); }
  });
  return out;
}

function piJoInfo_(p) {
  var jos = piParseJos_(p.jos).slice(0, 5);
  var items = jos.map(function (jo) {
    try {
      var i = piJoBasic_(jo);
      return i ? { jo: jo, found: true, customer: i.customer, amount: i.amount } : { jo: jo, found: false };
    } catch (e) { return { jo: jo, found: false, retry: true }; }
  });
  return { result: 'success', items: items };
}

// ------------------------------------------------------------------
//  Read side for the page
// ------------------------------------------------------------------
function piChats_(p, sess) {
  var chats = piReadAll_(PI_TAB_CHATS, PI_CHAT_HEADERS).rows.filter(function (c) { return String(c.StartedBy) === String(sess.name); });
  var out = chats.map(function (c) {
    return { chatId: c.ChatID, jos: String(c.JOs), customer: c.Customer, startedBy: c.StartedBy,
      lastActivity: piIso_(c.LastActivity), status: c.Status, lastText: c.LastText };
  });
  out.sort(function (a, b) { return a.lastActivity < b.lastActivity ? 1 : -1; });
  return { result: 'success', chats: out.slice(0, 300), me: sess.name };
}

function piIso_(v) {
  if (v instanceof Date) return Utilities.formatDate(v, 'Asia/Manila', "yyyy-MM-dd'T'HH:mm:ssXXX");
  return String(v || '');
}

function piMsgOut_(m) {
  var payments = [], flags = [];
  try { payments = m.Payments ? JSON.parse(m.Payments) : []; } catch (e) { /* ignore */ }
  try { flags = m.Flags ? JSON.parse(m.Flags) : []; } catch (e2) { /* ignore */ }
  return { msgId: m.MsgID, chatId: m.ChatID, time: piIso_(m.Time), sender: m.Sender, kind: m.Kind, text: m.Text,
    jos: String(m.JOs), note: m.Note, pictureIds: m.PictureIDs ? String(m.PictureIDs).split(',') : [],
    status: m.Status, error: m.LastError, payments: payments, flags: flags,
    confirmedBy: m.ConfirmedBy, confirmedAt: piIso_(m.ConfirmedAt), reviewNote: m.ReviewNote, serviceType: String(m.ServiceType || ''), paymentType: String(m.PaymentType || ''), paymentTypeLabel: piPayLabel_(String(m.PaymentType || '')), adminComments: String(m.AdminComments || ''), extraJos: String(m.ExtraJOs || '') };
}

function piMessages_(p, sess) {
  var chatId = String(p.chatId || '');
  var chat = piReadAll_(PI_TAB_CHATS, PI_CHAT_HEADERS).rows.filter(function (c) { return String(c.ChatID) === chatId; })[0];
  if (!chat || String(chat.StartedBy) !== String(sess.name)) return { result: 'error', error: 'Chat not found.' };
  var all = piReadAll_(PI_TAB_MSGS, PI_MSG_HEADERS).rows;
  var out = all.filter(function (m) { return String(m.ChatID) === chatId; }).map(piMsgOut_);
  out.sort(function (a, b) { return a.time < b.time ? -1 : (a.time > b.time ? 1 : 0); });
  return { result: 'success', chatId: chatId, jos: chat ? String(chat.JOs) : '', customer: chat ? chat.Customer : '', messages: out };
}

function piMs_(v) {
  if (v instanceof Date) return v.getTime();
  var d = new Date(String(v));
  return isNaN(d.getTime()) ? 0 : d.getTime();
}

/** Everything the page shows, in one call: the staff member's chats (newest activity first) with all their messages. */
function piFeed_(p, sess) {
  // admin opening one chat (chatId) or several at once (chatIds, comma separated) from the Master view
  var adminSet = null;
  if (sess.userType === 'admin' && (p.chatIds || p.chatId)) { adminSet = {}; String(p.chatIds || p.chatId).split(',').forEach(function (x) { x = String(x).trim(); if (x) adminSet[x] = true; }); }
  var chats = piReadAll_(PI_TAB_CHATS, PI_CHAT_HEADERS).rows.filter(function (c) {
    if (adminSet) return adminSet[String(c.ChatID)] === true && String(c.Status) !== 'Deleted';
    return String(c.StartedBy) === String(sess.name) && String(c.Status) !== 'Deleted';
  });
  var mine = {}; chats.forEach(function (c) { mine[String(c.ChatID)] = true; });
  var msgs = piReadAll_(PI_TAB_MSGS, PI_MSG_HEADERS).rows;
  var byChat = {};
  msgs.forEach(function (m) {
    if (m.Status === 'Deleted') return;
    var k = String(m.ChatID);
    if (!mine[k]) return;          // only the messages of the chats being returned are built
    (byChat[k] = byChat[k] || []).push(piMsgOut_(m));
  });
  var now = new Date().getTime();
  var out = chats.map(function (c) {
    var list = byChat[String(c.ChatID)] || [];
    list.sort(function (a, b) { return a.time < b.time ? -1 : (a.time > b.time ? 1 : 0); });
    var saved = list.some(function (m) { return m.kind === 'upload' && m.status === 'Saved'; });
    var until = piMs_(c.StartedAt) + PI_DELETE_MINUTES * 60000;
    return { chatId: c.ChatID, jos: String(c.JOs), customer: c.Customer, startedBy: c.StartedBy, startedAt: piIso_(c.StartedAt),
      lastActivity: piIso_(c.LastActivity), status: c.Status, messages: list,
      canDelete: !saved && now < until, deleteUntil: until, hasSaved: saved };
  });
  out.sort(function (a, b) { return a.lastActivity < b.lastActivity ? 1 : -1; });
  return { result: 'success', now: now, me: sess.name, deleteMinutes: PI_DELETE_MINUTES, chats: out.slice(0, 200) };
}

/** Delete ONE upload that was never saved (Please confirm / Needs review / Could not read / Rejected / waiting), at any age. Owner or admin only. Soft delete: the row stays in the sheet with who/when in ReviewNote. */
/** Removes one picture (p.slot, 0-based) from an upload that is not saved. The file stays in Drive; the sheet keeps a note of who removed it.
 *  Removing the 1st picture of a G-Cash / Other Online upload makes the next picture the payment screenshot, so it is read again.
 *  The last picture of a G-Cash / Other Online upload cannot be removed (delete the whole upload instead). */
/** How many uploads are not saved yet, by status: the staff member's own, or everybody's for an admin. */
function piCounts_(sess, p) {
  var everyone = sess.userType === 'admin' && String((p && p.scope) || 'all') !== 'mine';
  var chats = {};
  piReadAll_(PI_TAB_CHATS, PI_CHAT_HEADERS).rows.forEach(function (c) { chats[String(c.ChatID)] = c; });
  var counts = {};
  piReadAll_(PI_TAB_MSGS, PI_MSG_HEADERS).rows.forEach(function (m) {
    if (m.Kind !== 'upload' || m.Status === 'Saved' || m.Status === 'Deleted') return;
    var c = chats[String(m.ChatID)];
    if (!c || String(c.Status) === 'Deleted') return;
    if (!everyone && String(c.StartedBy) !== String(sess.name)) return;
    counts[m.Status] = (counts[m.Status] || 0) + 1;
  });
  return { result: 'success', counts: counts, scope: everyone ? 'all' : 'mine' };
}

/** Admin, read only: the newest rows of the Delivery tab that were NOT created or updated by this chat tool (Tool Name is not "Delivery Upload Tool"). */
function piMasterHistory_(p, sess) {
  if (sess.userType !== 'admin') return { result: 'error', error: 'Admins only.' };
  if (dmOn_()) return dmMasterHistory_();
  var LIMIT = 1500;
  var id = PropertiesService.getScriptProperties().getProperty('key');
  var hdr = (Sheets.Spreadsheets.Values.get(id, PI_TAB_DELIVERY + '!1:1').values || [[]])[0].map(piNorm_);
  var ix = function (n) { return hdr.indexOf(n); };
  var jorIdx = ix('jor'); if (jorIdx < 0) jorIdx = 0;
  var L = function (i) { return piColLetter_(i + 1); };
  var colLen = (Sheets.Spreadsheets.Values.get(id, PI_TAB_DELIVERY + '!' + L(jorIdx) + '2:' + L(jorIdx)).values || []).length;
  var lastRow = colLen + 1;
  var firstRow = Math.max(2, lastRow - LIMIT + 1);
  if (lastRow < 2) return { result: 'success', rows: [], total: 0 };
  var vals = Sheets.Spreadsheets.Values.get(id, PI_TAB_DELIVERY + '!A' + firstRow + ':' + L(hdr.length - 1) + lastRow).values || [];
  var rows = [], diag = { read: vals.length, noJo: 0, byTool: 0, noDate: 0, firstRow: firstRow, lastRow: lastRow, jorCol: jorIdx + 1 };
  vals.forEach(function (r, k) {
    var at = function (n) { var i = ix(n); return i > -1 && r[i] !== undefined ? String(r[i]).trim() : ''; };
    var jo = at('jor');
    if (!jo) { diag.noJo++; return; }
    if (at('toolname') === PI_TOOL_NAME) { diag.byTool++; return; }                  // already listed as a chat upload
    var ts = at('timestamp'), d = new Date(ts);
    if (isNaN(d.getTime())) {                                     // "M/d/yyyy H:mm:ss" read as Manila time
      var mm = ts.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)?)?/i);
      if (mm) {
        var hh = parseInt(mm[4] || '0', 10); if (mm[7]) { hh = hh % 12 + (/pm/i.test(mm[7]) ? 12 : 0); }
        d = new Date(Date.UTC(parseInt(mm[3], 10), parseInt(mm[1], 10) - 1, parseInt(mm[2], 10), hh - 8, parseInt(mm[5] || '0', 10), parseInt(mm[6] || '0', 10)));
      }
    }
    var time = isNaN(d.getTime()) ? '' : piIso_(d);
    if (!time) diag.noDate++;
    var amt = parseFloat(String(at('gcashtransamount')).replace(/[^0-9.\-]/g, ''));
    rows.push({ msgId: 'H' + (firstRow + k), time: time, timeText: at('timestamp'), uploader: at('deliverystaff'), userType: 'staff', jos: jo,
      customer: at('customername'), ref: at('gcashinfo'), amount: isNaN(amt) ? null : amt, paymentType: at('paymenttype'),
      paymentTypeLabel: piPayLabel_(at('paymenttype')), serviceType: at('servicetype'), status: 'History', confirmedBy: '', note: at('comments'),
      pictures: [at('media'), at('media2'), at('media3')].filter(function (u) { return /^https?:\/\//.test(u); }), hist: true });
  });
  diag.shown = rows.length;
  return { result: 'success', rows: rows.reverse(), total: colLen, shown: vals.length, diag: diag };
}

/** The admin adds a comment to any upload (also a saved one). Comments are kept on the upload row with who and when. */
function piAdminComment_(p, sess) {
  if (sess.userType !== 'admin') return { result: 'error', error: 'Admins only.' };
  var text = String(p.text || '').replace(/\s+/g, ' ').trim().slice(0, 500);
  if (!text) return { result: 'error', error: 'Type a comment first.' };
  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  PI_LOCK_HELD = true;
  try {
    var msgs = piReadAll_(PI_TAB_MSGS, PI_MSG_HEADERS);
    var m = msgs.rows.filter(function (x) { return String(x.MsgID) === String(p.uploadId) && x.Kind === 'upload'; })[0];
    if (!m || m.Status === 'Deleted') return { result: 'error', error: 'Upload not found.' };
    var line = sess.name + ' (' + Utilities.formatDate(new Date(), 'Asia/Manila', 'MM/dd/yyyy h:mm a') + '): ' + text;
    var all = (m.AdminComments ? String(m.AdminComments) + '\n' : '') + line;
    piUpdateCells_(msgs.sheet, PI_MSG_HEADERS, m._row, { AdminComments: all });
    return { result: 'success', adminComments: all };
  } finally {
    PI_LOCK_HELD = false;
    lock.releaseLock();
  }
}

function piDeletePicture_(p, sess) {
  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  PI_LOCK_HELD = true;
  try {
    var msgs = piReadAll_(PI_TAB_MSGS, PI_MSG_HEADERS);
    var m = msgs.rows.filter(function (x) { return String(x.MsgID) === String(p.uploadId) && x.Kind === 'upload'; })[0];
    if (!m || m.Status === 'Deleted') return { result: 'error', error: 'Upload not found.' };
    var chats = piReadAll_(PI_TAB_CHATS, PI_CHAT_HEADERS);
    var c = chats.rows.filter(function (x) { return String(x.ChatID) === String(m.ChatID); })[0];
    if (!c || String(c.Status) === 'Deleted') return { result: 'error', error: 'Upload not found.' };
    if (sess.userType !== 'admin' && String(c.StartedBy) !== String(sess.name)) return { result: 'error', error: 'Upload not found.' };
    if (['ReadyToConfirm', 'NeedsReview', 'Failed', 'Rejected', 'Queued'].indexOf(String(m.Status)) < 0) return { result: 'error', error: 'This upload is ' + m.Status + ' and its pictures cannot be deleted here.' };
    var ids = String(m.PictureIDs).split(',').filter(String);
    var slot = parseInt(p.slot, 10);
    if (isNaN(slot) || slot < 0 || slot >= ids.length) return { result: 'error', error: 'Picture not found.' };
    var needs = piNeedsScreenshot_(String(m.PaymentType || 'Auto'));
    if (needs && ids.length === 1) return { result: 'error', error: 'This is the payment screenshot. Delete the whole upload instead.' };
    var gone = ids.splice(slot, 1)[0];
    var now = piNowIso_();
    var patch = { PictureIDs: ids.join(','), ReviewNote: (m.ReviewNote ? String(m.ReviewNote) + ' | ' : '') + 'Picture ' + (slot + 1) + ' (' + gone + ') deleted by ' + sess.name + ' at ' + now };
    var requeue = needs && slot === 0;
    if (requeue) { patch.Status = 'Queued'; patch.Attempts = 0; patch.LastError = ''; patch.AIRead = ''; patch.Flags = ''; patch.Payments = ''; patch.ConfirmedBy = ''; patch.ConfirmedAt = ''; patch.Customer = ''; }
    piUpdateCells_(msgs.sheet, PI_MSG_HEADERS, m._row, patch);
    piAppendMsg_({ MsgID: piNewId_('S'), ChatID: c.ChatID, Time: now, Sender: 'System', Kind: 'system',
      Text: sess.name + ' deleted picture ' + (slot + 1) + '.' + (requeue ? ' The next picture is now the payment screenshot. Reading it again…' : ''), JOs: m.JOs });
    piUpdateCells_(chats.sheet, PI_CHAT_HEADERS, c._row, requeue ? { LastActivity: now, Status: 'Queued', LastText: 'Picture deleted, reading again' } : { LastActivity: now });
    if (requeue) piScheduleRun_(60);
    return { result: 'success', requeued: requeue };
  } finally {
    PI_LOCK_HELD = false;
    lock.releaseLock();
  }
}

function piDeleteUpload_(p, sess) {
  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  PI_LOCK_HELD = true;
  try {
    var msgs = piReadAll_(PI_TAB_MSGS, PI_MSG_HEADERS);
    var m = msgs.rows.filter(function (x) { return String(x.MsgID) === String(p.uploadId) && x.Kind === 'upload'; })[0];
    if (!m || m.Status === 'Deleted') return { result: 'error', error: 'Upload not found.' };
    var chats = piReadAll_(PI_TAB_CHATS, PI_CHAT_HEADERS);
    var c = chats.rows.filter(function (x) { return String(x.ChatID) === String(m.ChatID); })[0];
    if (!c || String(c.Status) === 'Deleted') return { result: 'error', error: 'Upload not found.' };
    if (sess.userType !== 'admin' && String(c.StartedBy) !== String(sess.name)) return { result: 'error', error: 'Upload not found.' };
    if (['ReadyToConfirm', 'NeedsReview', 'Failed', 'Rejected', 'Queued'].indexOf(String(m.Status)) < 0) return { result: 'error', error: 'This upload is ' + m.Status + ' and cannot be deleted here.' };
    var now = piNowIso_();
    piUpdateCells_(msgs.sheet, PI_MSG_HEADERS, m._row, { Status: 'Deleted', ReviewNote: 'Deleted by ' + sess.name + ' at ' + now + ' (not saved)' });
    var live = msgs.rows.filter(function (x) { return String(x.ChatID) === String(c.ChatID) && x.Kind === 'upload' && x.Status !== 'Deleted' && String(x.MsgID) !== String(m.MsgID); });
    if (!live.length) {
      piUpdateCells_(chats.sheet, PI_CHAT_HEADERS, c._row, { Status: 'Deleted', DeletedAt: now, DeletedBy: sess.name });
    } else {
      piAppendMsg_({ MsgID: piNewId_('S'), ChatID: c.ChatID, Time: now, Sender: 'System', Kind: 'system',
        Text: sess.name + ' deleted an upload that was not saved.', JOs: m.JOs });
      piUpdateCells_(chats.sheet, PI_CHAT_HEADERS, c._row, { LastActivity: now, LastText: 'Upload deleted' });
    }
    return { result: 'success' };
  } finally {
    PI_LOCK_HELD = false;
    lock.releaseLock();
  }
}

/** Delete a chat: only by the person who started it, within 30 minutes, and only while nothing in it has been saved to the Delivery tab. */
function piDeleteChat_(p, sess) {
  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  PI_LOCK_HELD = true;
  try {
    var chats = piReadAll_(PI_TAB_CHATS, PI_CHAT_HEADERS);
    var c = chats.rows.filter(function (x) { return String(x.ChatID) === String(p.chatId); })[0];
    if (!c || (String(c.StartedBy) !== String(sess.name) && sess.userType !== 'admin') || String(c.Status) === 'Deleted') return { result: 'error', error: 'Chat not found.' };
    if (new Date().getTime() > piMs_(c.StartedAt) + PI_DELETE_MINUTES * 60000) {
      return { result: 'error', error: 'Delete is only available for ' + PI_DELETE_MINUTES + ' minutes after the chat is started.' };
    }
    var msgs = piReadAll_(PI_TAB_MSGS, PI_MSG_HEADERS);
    var mine = msgs.rows.filter(function (m) { return String(m.ChatID) === String(c.ChatID); });
    if (mine.some(function (m) { return m.Kind === 'upload' && m.Status === 'Saved'; })) {
      return { result: 'error', error: 'This chat has a payment that is already saved to the Delivery tab, so it cannot be deleted. Ask the admin.' };
    }
    mine.forEach(function (m) { piUpdateCells_(msgs.sheet, PI_MSG_HEADERS, m._row, { Status: 'Deleted' }); });
    piUpdateCells_(chats.sheet, PI_CHAT_HEADERS, c._row, { Status: 'Deleted', DeletedAt: piNowIso_(), DeletedBy: sess.name });
    return { result: 'success' };
  } finally {
    PI_LOCK_HELD = false;
    lock.releaseLock();
  }
}

/** Staff edit of an upload they own, before anything is saved to the Delivery tab:
 *  - p.jos: new JO# for the whole chat (re-reads and re-checks every unsaved upload in it)
 *  - p.slot (0-2) + p.f0/p.m0: replace picture in that slot (slot = current count adds a new one, max 3). Slot 0 is the payment screenshot: it is read again. */
function piEdit_(p, sess) {
  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  PI_LOCK_HELD = true;
  try {
    var msgs = piReadAll_(PI_TAB_MSGS, PI_MSG_HEADERS);
    var m = msgs.rows.filter(function (x) { return String(x.MsgID) === String(p.uploadId) && x.Kind === 'upload'; })[0];
    if (!m) return { result: 'error', error: 'Upload not found.' };
    var chats = piReadAll_(PI_TAB_CHATS, PI_CHAT_HEADERS);
    var chat = chats.rows.filter(function (c) { return String(c.ChatID) === String(m.ChatID); })[0];
    if (!chat || (String(chat.StartedBy) !== String(sess.name) && sess.userType !== 'admin') || String(chat.Status) === 'Deleted' || String(m.Status) === 'Deleted') return { result: 'error', error: 'Chat not found.' };
    var mine = msgs.rows.filter(function (x) { return String(x.ChatID) === String(chat.ChatID) && x.Kind === 'upload' && x.Status !== 'Deleted'; });
    if (mine.some(function (x) { return x.Status === 'Reading'; })) return { result: 'error', error: 'It is being read right now. Try again in a minute.' };
    var now = piNowIso_();
    var who = sess.name;
    var clear = { Status: 'Queued', Attempts: 0, LastError: '', AIRead: '', Flags: '', Payments: '', ConfirmedBy: '', ConfirmedAt: '', ReviewNote: '', Customer: '' };
    var changed = false, requeue = false;

    // ---- change the JO# (whole chat)
    var newJos = String(p.jos || '').trim() ? piParseJos_(p.jos) : null;
    if (newJos && newJos.join(',') !== piParseJos_(chat.JOs).join(',')) {
      if (mine.some(function (x) { return x.Status === 'Saved'; })) return { result: 'error', error: 'A payment in this chat is already saved to the Delivery tab, so the JO# cannot be changed here. Ask the admin.' };
      var missingJos = piMissingJos_(newJos);
      if (missingJos.length) return { result: 'error', error: 'JO# Not Found (' + missingJos.join(', ') + ')' };
      var other = piFindChatForJos_(newJos, chats.rows.filter(function (c) { return String(c.ChatID) !== String(chat.ChatID); }));
      if (other) return { result: 'error', error: 'JO ' + newJos.join(', ') + ' already has a chat' + (String(other.StartedBy) === String(who) ? ' of yours. Add the upload there instead.' : ' started by ' + other.StartedBy + '. Ask the admin.') };
      var oldJos = piParseJos_(chat.JOs).join(', ');
      mine.forEach(function (x) {
        var patch = { JOs: newJos.join(',') };
        if (x.Status !== 'Rejected') { for (var k in clear) patch[k] = clear[k]; patch.ExtraJOs = ''; }    // a new JO# means a new customer: associated JOs are dropped
        piUpdateCells_(msgs.sheet, PI_MSG_HEADERS, x._row, patch);
      });
      piUpdateCells_(chats.sheet, PI_CHAT_HEADERS, chat._row, { JOs: newJos.join(','), Customer: '', Status: 'Queued', LastActivity: now, LastText: 'JO changed, checking again' });
      piAppendMsg_({ MsgID: piNewId_('S'), ChatID: chat.ChatID, Time: now, Sender: 'System', Kind: 'system',
        Text: who + ' changed the JO# from ' + oldJos + ' to ' + newJos.join(', ') + '. Checking again…', JOs: newJos.join(',') });
      m.JOs = newJos.join(','); changed = true; requeue = true;
    }

    // ---- replace / add a picture
    if (p.slot !== undefined && p.slot !== '' && p.f0) {
      if (m.Status === 'Saved') return { result: 'error', error: 'This one is already saved to the Delivery tab, so its pictures cannot be changed here. Ask the admin.' };
      var ids = String(m.PictureIDs).split(',').filter(String);
      var slot = parseInt(p.slot, 10);
      if (isNaN(slot) || slot < 0 || slot > ids.length || slot >= PI_MAX_PICTURES) return { result: 'error', error: 'You can have up to ' + PI_MAX_PICTURES + ' pictures.' };
      var mime = String(p.m0 || 'image/jpeg');
      if (['image/jpeg', 'image/png', 'image/webp', 'application/pdf'].indexOf(mime) === -1) mime = 'image/jpeg';
      var ext = mime === 'application/pdf' ? 'pdf' : (mime === 'image/png' ? 'png' : (mime === 'image/webp' ? 'webp' : 'jpg'));
      var blob = Utilities.newBlob(Utilities.base64Decode(p.f0), mime, 'PI_' + piParseJos_(m.JOs)[0] + '_' + m.MsgID + '_r' + piNewId_('') + '.' + ext);
      var newId = piGetUploadFolder_().createFile(blob).getId();   // the old file stays in Drive
      var added = slot === ids.length;
      ids[slot] = newId;
      var patch2 = { PictureIDs: ids.join(',') };
      if (slot === 0) { for (var k2 in clear) patch2[k2] = clear[k2]; requeue = true; }
      piUpdateCells_(msgs.sheet, PI_MSG_HEADERS, m._row, patch2);
      var label = slot === 0 ? 'the payment screenshot (1st picture)' : 'picture ' + (slot + 1);
      piAppendMsg_({ MsgID: piNewId_('S'), ChatID: chat.ChatID, Time: now, Sender: 'System', Kind: 'system',
        Text: who + (added ? ' added ' : ' replaced ') + label + '.' + (slot === 0 ? ' Reading it again…' : ''), JOs: m.JOs });
      piUpdateCells_(chats.sheet, PI_CHAT_HEADERS, chat._row, slot === 0 ? { LastActivity: now, Status: 'Queued', LastText: 'Payment screenshot replaced' } : { LastActivity: now });
      changed = true;
    }
    if (!changed) return { result: 'error', error: 'Nothing to change.' };
    if (requeue) piScheduleRun_(60);
    return { result: 'success', requeued: requeue };
  } finally {
    PI_LOCK_HELD = false;
    lock.releaseLock();
  }
}

/** Returns one picture as a data URL (only pictures that belong to an inbox row). */
function piPicture_(p, sess) {
  var id = String(p.fileId || '');
  var rows = piReadAll_(PI_TAB_MSGS, PI_MSG_HEADERS).rows;
  var mine = piReadAll_(PI_TAB_CHATS, PI_CHAT_HEADERS).rows.filter(function (c) { return String(c.StartedBy) === String(sess.name); }).map(function (c) { return String(c.ChatID); });
  var ok = rows.some(function (m) { return (sess.userType === 'admin' || mine.indexOf(String(m.ChatID)) > -1) && String(m.PictureIDs).split(',').indexOf(id) > -1; });
  if (!ok) return { result: 'error', error: 'Not found.' };
  var file = DriveApp.getFileById(id);
  if (String(p.full) !== '1') {
    try {
      var th = file.getThumbnail();
      if (th) return { result: 'success', mime: th.getContentType(), data: Utilities.base64Encode(th.getBytes()), thumb: true };
    } catch (e) { /* no thumbnail yet: send the picture itself */ }
  }
  var blob = file.getBlob();
  return { result: 'success', mime: blob.getContentType(), data: Utilities.base64Encode(blob.getBytes()) };
}

// ------------------------------------------------------------------
//  Background processing
// ------------------------------------------------------------------
function piScheduleRun_(seconds) {
  var pending = ScriptApp.getProjectTriggers().some(function (t) { return t.getHandlerFunction() === 'processInbox'; });
  if (!pending) ScriptApp.newTrigger('processInbox').timeBased().after(seconds * 1000).create();
}

function piClearRunTriggers_() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'processInbox') ScriptApp.deleteTrigger(t);
  });
}

/** Every 15 minutes: un-stick rows left in Reading and start a run if work is waiting. */
function processInboxSafety() {
  try { piFixSameJoRejected_(true, false); } catch (e) { Logger.log('piFixSameJoRejected_ ' + e); }
  try { piBackfillConfirmer_(); } catch (e) { Logger.log('piBackfillConfirmer_ ' + e); }
  try { piRefIndexCached_(false); } catch (e) { Logger.log('raw index warm ' + e); }      // keeps the shop app's raw data check fast
  try { piRefVerifyStore_(''); } catch (e) { Logger.log('verify warm ' + e); }          // keeps the Master view's raw data column fast
  piFlagUnconfirmed_();
  try { if (piReadSaveQueue_().length) piScheduleSaves_(5); } catch (e) { Logger.log('save queue ' + e); }      // a Confirm whose Delivery write never ran
  var rows = piReadAll_(PI_TAB_MSGS, PI_MSG_HEADERS);
  var waiting = false;
  var now = new Date().getTime();
  rows.rows.forEach(function (m) {
    if (m.Kind !== 'upload') return;
    if (m.Status === 'Reading') {
      var t = m.Time instanceof Date ? m.Time.getTime() : new Date(m.Time).getTime();
      if (now - t > 10 * 60 * 1000) { piUpdateCells_(rows.sheet, PI_MSG_HEADERS, m._row, { Status: 'Queued' }); waiting = true; }
    }
    if (m.Status === 'Queued') waiting = true;
    if (m.Status === 'Saving' && !CacheService.getScriptCache().get('pi_saving_' + m.MsgID)) piUpdateCells_(rows.sheet, PI_MSG_HEADERS, m._row, { Status: 'ReadyToConfirm' });   // a save that died: back to Ready after 10 minutes
  });
  if (waiting) processInbox();
}

function processInbox() {
  piClearRunTriggers_();
  piRunQueue_(false);
}

/** Reads every waiting upload. fromKick = the page asked for it right after an upload (no trigger needed if someone else is already reading). */
function piRunQueue_(fromKick) {
  // A cache flag (not the script lock) marks "someone is already reading", so uploads and Confirm are never held up by a slow read.
  var cache = CacheService.getScriptCache();
  if (cache.get('pi_runner')) { if (!fromKick) piScheduleRun_(60); return; }
  cache.put('pi_runner', '1', 300);
  var started = new Date().getTime();
  try {
    while (new Date().getTime() - started < 4 * 60 * 1000) {          // stop well before the 6 minute limit
      var rows = piReadAll_(PI_TAB_MSGS, PI_MSG_HEADERS);
      var next = null;
      for (var i = 0; i < rows.rows.length; i++) {
        if (rows.rows[i].Kind === 'upload' && rows.rows[i].Status === 'Queued') { next = rows.rows[i]; break; }
      }
      if (!next) return;
      try { piProcessOne_(rows.sheet, next); }
      catch (err) {
        Logger.log('processInbox row error: ' + (err.stack || err));
        piHandleFailure_(rows.sheet, next, String(err.message || err));
      }
    }
    piScheduleRun_(10);        // time ran out, rows remain
  } finally {
    cache.remove('pi_runner');
  }
}

function piHandleFailure_(sh, m, message) {
  var attempts = (parseInt(m.Attempts, 10) || 0);
  if (attempts < PI_MAX_ATTEMPTS) {
    piUpdateCells_(sh, PI_MSG_HEADERS, m._row, { Status: 'Queued', LastError: message });
    piScheduleRun_(45);
  } else {
    piFinish_(sh, m, 'Failed', 'Could not read this upload after ' + PI_MAX_ATTEMPTS + ' tries (' + message + '). Please send it again.', {
      LastError: message });
  }
}

/** Marks the upload row, adds the system reply, updates the chat row. */
var PI_LAST_TEXT = '';      // the last chat reply written by piFinish_ (the shop app call returns its reasons)
function piFinish_(sh, m, status, replyText, extraCells) {
  PI_LAST_TEXT = String(replyText || '');
  var chatNow = piReadAll_(PI_TAB_CHATS, PI_CHAT_HEADERS).rows.filter(function (c) { return String(c.ChatID) === String(m.ChatID); })[0];
  if (chatNow && String(chatNow.Status) === 'Deleted' && status !== 'Saved') {
    piUpdateCells_(sh, PI_MSG_HEADERS, m._row, { Status: 'Deleted' });
    return;
  }
  var cells = { Status: status };
  for (var k in (extraCells || {})) cells[k] = extraCells[k];
  piUpdateCells_(sh, PI_MSG_HEADERS, m._row, cells);
  var now = piNowIso_();
  piAppendMsg_({ MsgID: piNewId_('S'), ChatID: m.ChatID, Time: now, Sender: 'System', Kind: 'system', Text: replyText, JOs: m.JOs, Status: status });
  var chats = piReadAll_(PI_TAB_CHATS, PI_CHAT_HEADERS);
  for (var i = 0; i < chats.rows.length; i++) {
    if (String(chats.rows[i].ChatID) === String(m.ChatID)) {
      var patch = { LastActivity: now, Status: status, LastText: replyText.slice(0, 140) };
      if (cells.Customer) patch.Customer = cells.Customer;
      piUpdateCells_(chats.sheet, PI_CHAT_HEADERS, chats.rows[i]._row, patch);
      break;
    }
  }
}

function piPeso_(n) { return '₱' + Number(n).toLocaleString('en-PH', { minimumFractionDigits: 2, maximumFractionDigits: 2 }); }

var PI_COMBINED_ID = '1lgYM5Vi5Atkn2mB28ONnvWVXzNNBTOkCrD2OeSec-bA';   // LavarFreeBieFile, tab "Combined" (the POS master list the Portal and the Audit use)

function piColLetter_(n) {   // 1 -> A, 27 -> AA
  var out = '';
  while (n > 0) { var r = (n - 1) % 26; out = String.fromCharCode(65 + r) + out; n = Math.floor((n - 1) / 26); }
  return out;
}

/** Which column holds what, found by header name (so a moved column does not break this). Remembered for an hour. */
function piCombinedCols_() {
  var cache = CacheService.getScriptCache();
  var hit = cache.get('pi_ccols');
  if (hit) return JSON.parse(hit);
  var hdr = (Sheets.Spreadsheets.Values.get(PI_COMBINED_ID, 'Combined!1:1').values || [[]])[0];
  var find = function (name, fallback) {
    for (var i = 0; i < hdr.length; i++) if (String(hdr[i]).trim().toLowerCase() === name.toLowerCase()) return i + 1;
    return fallback;
  };
  var cols = { jor: find('JOR', 3), created: find('DATECreatedR', 4), name: find('CustomerNameR', 5), fixed: find('Corrected Names', 22),
    amount: find('TOTAL AMOUNT', 12), mark: find('SERVICE NAME', 10) };
  cache.put('pi_ccols', JSON.stringify(cols), 3600);
  return cols;
}

function piSerialToDate_(v) {
  // spreadsheet date/time (Manila wall clock) -> real moment
  if (typeof v === 'number') return new Date(Math.round((v - 25569) * 86400000) - 8 * 3600000);
  var d = new Date(String(v).replace(' ', 'T'));
  return isNaN(d.getTime()) ? null : d;
}

/**
 * Customer, JO total and JO created date from the Combined tab (the JO's own row, marked SERVICE NAME).
 * Remembered for 10 minutes (not-found for 30 seconds) so typing a JO, sending and reading never repeat the search.
 */
function piJoBasic_(jo) {
  var cache = CacheService.getScriptCache();
  var key = 'pi_jb2_' + jo;
  var hit = cache.get(key);
  if (hit) { var h = JSON.parse(hit); return h.nf ? null : { jo: jo, customer: h.customer, amount: h.amount, created: h.created ? new Date(h.created) : null, posCreated: h.pc === undefined ? '' : h.pc, posName: h.pn === undefined ? '' : h.pn, posAmount: h.pa === undefined ? '' : h.pa }; }

  var c = piCombinedCols_();
  var jorL = piColLetter_(c.jor), markL = piColLetter_(c.mark);
  var b = Sheets.Spreadsheets.Values.batchGet(PI_COMBINED_ID, {
    ranges: ['Combined!' + jorL + '2:' + jorL, 'Combined!' + markL + '2:' + markL], valueRenderOption: 'UNFORMATTED_VALUE' });
  var jors = (b.valueRanges[0] && b.valueRanges[0].values) || [];
  var marks = (b.valueRanges[1] && b.valueRanges[1].values) || [];
  var out = null;
  for (var i = jors.length - 1; i >= 0; i--) {                    // newest JOs are at the bottom
    var v = jors[i] && jors[i][0];
    if (v === undefined || v === null) continue;
    if (String(v).trim().replace(/^#/, '') !== jo) continue;
    var m = marks[i] && marks[i][0];
    if (String(m === undefined ? '' : m).trim().toUpperCase() !== 'SERVICE NAME') continue;
    var r = i + 2;
    var lo = Math.min(c.created, c.name, c.fixed, c.amount), hi = Math.max(c.created, c.name, c.fixed, c.amount);
    var row = Sheets.Spreadsheets.Values.get(PI_COMBINED_ID, 'Combined!' + piColLetter_(lo) + r + ':' + piColLetter_(hi) + r,
      { valueRenderOption: 'UNFORMATTED_VALUE', dateTimeRenderOption: 'SERIAL_NUMBER' }).values;
    var vals = (row && row[0]) || [];
    var at = function (col) { var x = vals[col - lo]; return x === undefined ? '' : x; };
    var name = String(at(c.fixed) || '').trim() || String(at(c.name) || '').trim();
    var amt = typeof at(c.amount) === 'number' ? at(c.amount) : parseFloat(String(at(c.amount)).replace(/[^0-9.\-]/g, ''));
    var created = at(c.created) === '' ? null : piSerialToDate_(at(c.created));
    out = { jo: jo, customer: name, amount: isNaN(amt) ? null : amt, created: created };
    // the values the old Delivery formulas returned: Combined B (Created Date), E (POS Name) and L (POS Amount), as they are in Combined
    try {
      var rawB = Sheets.Spreadsheets.Values.get(PI_COMBINED_ID, 'Combined!B' + r, { valueRenderOption: 'UNFORMATTED_VALUE', dateTimeRenderOption: 'SERIAL_NUMBER' }).values;
      out.posCreated = rawB && rawB[0] && rawB[0][0] !== undefined ? rawB[0][0] : '';
    } catch (eb) { out.posCreated = ''; }
    out.posName = at(c.name);
    out.posAmount = at(c.amount);
    break;
  }
  cache.put(key, JSON.stringify(out ? { customer: out.customer, amount: out.amount, created: out.created ? out.created.toISOString() : '', pc: out.posCreated, pn: out.posName, pa: out.posAmount } : { nf: 1 }), out ? 600 : 30);
  return out;
}

function piLookupJo_(jo) {
  var b = piJoBasic_(jo);
  if (!b) return null;
  return { jo: jo, customer: b.customer, amount: b.amount, created: b.created, uniqueId: '' };
}

function piDupCheck_(ref, ownJos) {
  // Same lookup delivery.html uses ("Already used" message). 000000 is the allowed placeholder.
  if (!ref || ref === '000000') return null;
  if (dmOn_()) return dmDupCheck_(ref, ownJos);
  var sbDup = piSbDupRef_(ref, ownJos);        // a save that is still waiting to be copied into the Delivery tab
  if (sbDup) return sbDup;
  try {
    var r = UrlFetchApp.fetch(PI_LOOKUP_URL + '?action=lookupGcashDetails&gcashRef=' + encodeURIComponent(ref), { muteHttpExceptions: true });
    var d = JSON.parse(r.getContentText());
    if (d.result === 'success' && d.data && d.data.length) {
      // A row of THIS upload's own JO(s) is not a duplicate: it is the same payment already on that JO (for example an earlier Confirm
      // that wrote the row but did not finish), and saving again only updates that row.
      var own = (ownJos || []).map(function (j) { return String(j).replace(/^#/, '').trim().toLowerCase(); });
      for (var k = 0; k < d.data.length; k++) {
        if (own.indexOf(String(d.data[k].jor).replace(/^#/, '').trim().toLowerCase()) < 0) return { jor: d.data[k].jor, customer: d.data[k].customerName };
      }
      return null;
    }
  } catch (e) { Logger.log('dup check failed: ' + e); }
  // Refs with letters (Other Online Banking): the same ref in another upper/lower case counts as already used. Compared trimmed and case-insensitive on the Delivery tab.
  if (/[A-Za-z]/.test(ref)) {
    try {
      var want = String(ref).trim().toLowerCase(), map = piDeliveryRefMap_();
      for (var jo in map) if (String(map[jo]).trim().toLowerCase() === want && (ownJos || []).map(function (j) { return String(j).replace(/^#/, '').trim().toLowerCase(); }).indexOf(String(jo).replace(/^#/, '').trim().toLowerCase()) < 0) return { jor: jo, customer: '' };
    } catch (e2) { Logger.log('dup check (letters) failed: ' + e2); }
  }
  return null;
}

function piProcessOne_(sh, m) {
  var cur = String(sh.getRange(m._row, PI_MSG_HEADERS.indexOf('Status') + 1).getValue());
  if (cur !== 'Queued') return;
  var attempts = (parseInt(m.Attempts, 10) || 0) + 1;
  piUpdateCells_(sh, PI_MSG_HEADERS, m._row, { Status: 'Reading', Attempts: attempts });
  m.Attempts = attempts;

  piHealExtraJos_(sh, m);
  var jos = piParseJos_(m.JOs);
  var ids = String(m.PictureIDs).split(',').filter(String).slice(0, 1);   // only the 1st picture is the payment screenshot

  var chosenType = String(m.PaymentType || '') || 'Auto';     // old uploads (before the choice existed) were screenshots
  if (!piNeedsScreenshot_(chosenType)) { piProcessNoPay_(sh, m, jos, chosenType); return; }

  // 1) read the payment screenshot
  var reads = [];
  for (var i = 0; i < ids.length; i++) {
    if (PI_PRE_READ) { var pre0 = JSON.parse(JSON.stringify(PI_PRE_READ)); pre0.fileId = ids[i]; reads.push(pre0); continue; }
    var blob = DriveApp.getFileById(ids[i]).getBlob();
    var out = piTime_('gemini', function () { return analyzeGcashScreenshot(Utilities.base64Encode(blob.getBytes()), blob.getContentType(), chosenType === 'Other Online Banking'); });
    var parsed = JSON.parse(out.getContent());
    if (parsed.error) throw new Error(parsed.error);
    parsed.fileId = ids[i];
    reads.push(parsed);
  }

  if (chosenType === 'Auto') {                  // older page: take the type from the screenshot
    var rt = reads.length && reads[0].paymentType;
    chosenType = rt === 'Other Online Banking' ? 'Other Online Banking' : 'G-Cash';
  }
  // 2) unique payments by reference
  var payments = [], seen = {};
  reads.forEach(function (r) {
    var ref = String(r.fullRefNo || r.shortRefNo || '').replace(/\s+/g, '');
    if (!ref) return;
    if (seen[ref]) return;
    seen[ref] = true;
    payments.push({ ref: ref, amount: parseFloat(r.amount) || 0, paymentType: chosenType, readType: r.paymentType || '',
      transactionDate: r.transactionDate || '', fileId: r.fileId });
  });
  var noRef = false;
  if (!payments.length) {
    // Like delivery.html: no reference number visible -> a NOREF placeholder is allowed (flagged), as long as a payment was read at all.
    var r0 = reads[0] || {};
    if (!(parseFloat(r0.amount) > 0)) {
      piFinish_(sh, m, 'Failed', 'I could not read a payment in the screenshot. Please send a clearer picture of the payment.', { AIRead: JSON.stringify(reads) });
      return;
    }
    noRef = true;
    payments.push({ ref: 'NOREF-' + piNewId_('').slice(-8).toUpperCase(), amount: parseFloat(r0.amount) || 0, paymentType: chosenType, readType: r0.paymentType || '',
      transactionDate: r0.transactionDate || '', fileId: r0.fileId });
  }

  // Whatever the user picked, the screenshot decides: a GCash receipt is G-Cash, any other bank / e-wallet is Other Online Banking.
  // (A ref with letters or symbols can only be Other Online Banking.) The type is corrected here and the user is told in the chat.
  var pickedType = chosenType, autoSwitched = false;
  var readT = String((payments[0] && payments[0].readType) || '');
  var wantType = chosenType;
  if (readT === 'G-Cash' || readT === 'Other Online Banking') wantType = readT;
  else if (!noRef && chosenType === 'G-Cash' && payments.some(function (x) { return /[^0-9]/.test(x.ref); })) wantType = 'Other Online Banking';
  if (wantType !== chosenType) {
    chosenType = wantType;
    payments.forEach(function (x) { x.paymentType = chosenType; });
    autoSwitched = true;
  }

  // Reference format: G-Cash = digits only, 6 to 50. Other Online Banking = letters, numbers and symbols, 6 to 50 characters. (A NOREF placeholder is exempt.)
  if (!noRef) {
    for (var fi = 0; fi < payments.length; fi++) {
      var refOk = chosenType === 'Other Online Banking' ? /^[\x21-\x7E]{6,50}$/.test(payments[fi].ref) : /^\d{6,50}$/.test(payments[fi].ref);
      if (!refOk) {
        piFinish_(sh, m, 'Rejected', 'Reference # "' + payments[fi].ref + '" is not valid. It must be ' + (chosenType === 'Other Online Banking' ? 'letters, numbers or symbols, 6 to 50 characters, no spaces.' : 'numbers only, 6 to 50 digits.') + '\nUpload not allowed. Nothing was saved. Send a clearer screenshot.',
          { AIRead: JSON.stringify(reads), Payments: JSON.stringify(payments), LastError: '' });
        return;
      }
    }
  }

  // 3) JO details
  var flags = [], review = [], warn = [];
  var joInfo = [];
  for (var j = 0; j < jos.length; j++) {
    var info = piTime_('jolookup', function () { return piLookupJo_(jos[j]); });
    if (!info) { review.push('JO ' + jos[j] + ' was not found in the Combined list yet.'); continue; }
    joInfo.push(info);
  }
  var customer = joInfo.length ? joInfo[0].customer : '';
  // JOs the staff member associated with this payment (they count toward the JO total and are attached on Confirm)
  var extras = piParseJos_(m.ExtraJOs).filter(function (x) { return jos.indexOf(x) < 0 && piIsJo_(x); });   // stray non-JO values are ignored
  var portalPaid = extras.length ? piPortalPaidSet_() : {};
  var extraInfo = [];
  extras.forEach(function (x) {
    var inf = piLookupJo_(x);
    if (!inf) { review.push('Associated JO ' + x + ' was not found in the Combined list.'); return; }
    if (portalPaid[String(x).toLowerCase()]) { review.push('Associated JO ' + x + ' is already paid in the Payments Portal.'); return; }
    extraInfo.push(inf);
  });

  // 4) checks
  if (jos.length > 1 && payments.length > 1) review.push('Several JOs and several different references in one upload. Please upload them one JO at a time.');

  // A reference number that is already used on another JO is not allowed: the upload is rejected, nothing is saved.
  for (var di = 0; di < payments.length && !noRef; di++) {
    var dup = piTime_('dupcheck', function () { return piDupCheck_(payments[di].ref, jos); });
    if (dup) {
      piFinish_(sh, m, 'Rejected', 'Ref # ' + payments[di].ref + ' already used on JO ' + dup.jor + (dup.customer ? ' (' + dup.customer + ')' : '') +
        '.\nUpload not allowed. Nothing was saved.', { AIRead: JSON.stringify(reads), Payments: JSON.stringify(payments), Customer: customer, LastError: '' });
      return;
    }
  }

  if (noRef) {
    flags.push({ type: 'NoRef', text: 'NOREF: no reference number visible in the screenshot (' + payments[0].ref + ')' });
    warn.push('No reference number was visible in this screenshot. You may still confirm. It will be flagged (' + payments[0].ref + ') for manual verification.');
  }
  var readType = String(payments[0].readType || '');
  if (autoSwitched) warn.push('You chose ' + piPayLabel_(pickedType) + ', but this screenshot is ' + (chosenType === 'G-Cash' ? 'a GCash receipt' : 'not a GCash receipt (another bank or e-wallet)') + '. I changed the payment type to ' + piPayLabel_(chosenType) + '. Press Not right if that is wrong.');
  else if (readType && readType !== chosenType && (readType === 'G-Cash' || readType === 'Other Online Banking')) {
    warn.push('You chose ' + piPayLabel_(chosenType) + ' but the screenshot looks like ' + piPayLabel_(readType) + '. It will be saved as ' + piPayLabel_(chosenType) + '. Press Not right if that is wrong.');
  }
  var scanned = payments.reduce(function (s, x) { return s + x.amount; }, 0);
  var joTotal = joInfo.concat(extraInfo).reduce(function (s, x) { return s + (x.amount || 0); }, 0);
  if (joInfo.length && joTotal > 0) {
    var diff = Math.abs(scanned - joTotal);
    if (diff > PI_AMOUNT_SOFT_LIMIT) {
      var tag = scanned < joTotal ? 'UNDERPAID' : 'OVERPAID';
      var line = tag + ': Scanned ' + piPeso_(scanned) + ' vs JO ' + piPeso_(joTotal) + ' (' + (scanned < joTotal ? 'Short' : 'Excess') + ' ' + piPeso_(diff) + ')';
      flags.push({ type: 'AmountMismatch', text: line });
      if (diff > PI_AMOUNT_HARD_LIMIT) review.push('Amount ' + piPeso_(scanned) + ' vs JO ' + piPeso_(joTotal) + ' (' + (scanned < joTotal ? 'short ' : 'over ') + piPeso_(diff) + ').');
      else warn.push('Amount is ' + (scanned < joTotal ? 'short ' : 'over ') + piPeso_(diff) + ' vs the JO total ' + piPeso_(joTotal) + '. It will be flagged.');
    }
  }
  var created = joInfo.length ? joInfo[0].created : null;
  payments.forEach(function (pay) {
    if (!pay.transactionDate) return;
    var d = new Date(String(pay.transactionDate).replace(' ', 'T'));
    if (isNaN(d.getTime())) return;
    if (created && created.getTime() - d.getTime() > PI_DATE_GRACE_MS) {      // flag + warning only (as delivery.html): still confirmable
      flags.push({ type: 'DateBeforeJO', text: 'DATE_BEFORE_JO: Scanned ' + pay.transactionDate + ' vs JO Created ' + Utilities.formatDate(created, 'Asia/Manila', 'yyyy-MM-dd HH:mm') });
      warn.push('Payment date ' + pay.transactionDate + ' is earlier than the JO was created. It will be flagged.');
    }
    var daysAgo = Math.floor((new Date().getTime() - d.getTime()) / 86400000);
    if (daysAgo >= PI_OLD_RECEIPT_DAYS) {
      flags.push({ type: 'OldReceipt', text: 'OLD_RECEIPT: Scanned ' + pay.transactionDate + ' (' + daysAgo + ' days ago)' });
      review.push('The receipt is ' + daysAgo + ' days old.');
    }
  });

  // Delivery tab: is this JO already a delivery record (the payment is added to it) or new (a new row is created)?
  var deliveryLines = [];
  jos.forEach(function (jo) {
    var d = piTime_('deliveryinfo', function () { return piDeliveryInfo_(jo); });
    if (d.error) { deliveryLines.push('JO ' + jo + ': could not check the Delivery tab.'); return; }
    if (!d.exists) { deliveryLines.push('JO ' + jo + ': no delivery record yet. A new ' + (m.ServiceType || 'Delivery') + ' row will be created.'); return; }
    var who = d.staff ? ' (delivered by ' + d.staff + (d.when ? ', ' + d.when : '') + ')' : '';
    if (d.ref && !/^NOREF/i.test(d.ref) && d.ref !== payments[0].ref) {
      // An earlier payment on the JO no longer needs a review: the payment ref is saved as a new Delivery row for the JO (and shared with any associated JOs).
      deliveryLines.push('JO ' + jo + ': delivery record found' + who + ' and it already has payment ref ' + d.ref + '. This payment will be saved as an additional Delivery row.');
      warn.push('JO ' + jo + ' already has payment ref ' + d.ref + '. This one is saved as an extra payment row. Check it is right before you confirm.');
    } else {
      deliveryLines.push('JO ' + jo + ': delivery record found' + who + '. The payment will be added to it.');
    }
  });

  extraInfo.forEach(function (x) {
    var d = piDeliveryInfo_(x.jo);
    if (d.ref && !/^NOREF/i.test(d.ref) && d.ref !== payments[0].ref) {
      deliveryLines.push('JO ' + x.jo + ' (associated): already has payment ref ' + d.ref + '.');
      review.push('Associated JO ' + x.jo + ' already has payment ref ' + d.ref + '.');
    } else deliveryLines.push('JO ' + x.jo + ' (associated, ' + piPeso_(x.amount) + '): ref ' + payments[0].ref + ' will be attached when you confirm.');
  });

  var summary = payments.map(function (x) {
    return piPayLabel_(x.paymentType) + ' · Ref ' + x.ref + ' · ' + piPeso_(x.amount) + (x.transactionDate ? ' · ' + x.transactionDate : '');
  }).join('\n');
  var cells = { AIRead: JSON.stringify(reads), Payments: JSON.stringify(payments), Flags: JSON.stringify(flags), Customer: customer, LastError: '' };
  if (autoSwitched) cells.PaymentType = chosenType;      // the chat now shows the corrected type

  if (review.length) {
    piFinish_(sh, m, 'NeedsReview', 'I read:\n' + summary + '\n\n' + deliveryLines.join('\n') + '\n\nNeeds review first:\n- ' + review.join('\n- '), cells);
  } else {
    piFinish_(sh, m, 'ReadyToConfirm', 'I read:\n' + summary + '\nJO ' + jos.join(', ') + (customer ? ' · ' + customer : '') + (joTotal ? ' · JO total ' + piPeso_(joTotal) : '') + '\n' + deliveryLines.join('\n') +
      (warn.length ? '\n\n' + warn.map(function (w) { return '⚠ ' + w; }).join('\n') : '') + '\n\nIs this correct? Press Confirm to save it.', cells);
  }
}

/** Cash / Unpaid: no screenshot and no reference number. Only the JO, service type and payment type are checked. */
function piProcessNoPay_(sh, m, jos, payType) {
  var review = [], warn = [], joInfo = [];
  jos.forEach(function (jo) {
    var info = piLookupJo_(jo);
    if (!info) review.push('JO ' + jo + ' was not found in the Combined list yet.'); else joInfo.push(info);
  });
  var customer = joInfo.length ? joInfo[0].customer : '';
  var label = piPayLabel_(payType);
  var deliveryLines = [];
  jos.forEach(function (jo) {
    var d = piDeliveryInfo_(jo);
    if (d.error) { deliveryLines.push('JO ' + jo + ': could not check the Delivery tab.'); return; }
    if (!d.exists) { deliveryLines.push('JO ' + jo + ': no delivery record yet. A new ' + (m.ServiceType || 'Delivery') + ' row will be created.'); return; }
    var who = d.staff ? ' (delivered by ' + d.staff + (d.when ? ', ' + d.when : '') + ')' : '';
    if (d.ref && !/^NOREF/i.test(d.ref)) {
      deliveryLines.push('JO ' + jo + ': delivery record found' + who + ' and it already has payment ref ' + d.ref + '.');
      review.push('JO ' + jo + ' already has a payment (ref ' + d.ref + '). Is ' + label + ' right?');
    } else if (d.paymentType && d.paymentType !== payType) {
      deliveryLines.push('JO ' + jo + ': delivery record found' + who + ' and it says ' + piPayLabel_(d.paymentType) + '.');
      review.push('JO ' + jo + ' already says ' + piPayLabel_(d.paymentType) + ', not ' + label + '.');
    } else {
      deliveryLines.push('JO ' + jo + ': delivery record found' + who + '. ' + label + ' will be added to it.');
    }
  });
  if (payType === 'Cash') warn.push('Cash: no screenshot or reference number needed. No amount is checked.');
  var payments = [{ ref: '', amount: 0, paymentType: payType, noPay: true }];
  var cells = { AIRead: '', Payments: JSON.stringify(payments), Flags: '[]', Customer: customer, LastError: '' };
  var head = 'Payment type: ' + label + '\nJO ' + jos.join(', ') + (customer ? ' \u00b7 ' + customer : '') + '\n' + deliveryLines.join('\n');
  if (review.length) piFinish_(sh, m, 'NeedsReview', head + '\n\nNeeds review first:\n- ' + review.join('\n- '), cells);
  else piFinish_(sh, m, 'ReadyToConfirm', head + (warn.length ? '\n\n' + warn.map(function (w) { return '\u26a0 ' + w; }).join('\n') : '') + '\n\nIs this correct? Press Confirm to save it.', cells);
}

// ------------------------------------------------------------------
//  Delivery tab writes
// ------------------------------------------------------------------
function piNorm_(s) { return String(s).toLowerCase().replace(/[^a-z0-9]/g, ''); }

function piDeliverySheet_() {
  var sh = piSs_().getSheetByName(PI_TAB_DELIVERY);
  var headers = sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0];
  if (headers.map(piNorm_).indexOf('toolname') < 0) {          // add the "Tool Name" column once, at the end
    sh.getRange(1, headers.length + 1).setValue('Tool Name');
    headers.push('Tool Name');
  }
  return { sheet: sh, headers: headers, norm: headers.map(piNorm_) };
}

function piFindDeliveryRow_(d, jo) {
  var jorIdx = d.norm.indexOf('jor');
  if (jorIdx < 0) jorIdx = 0;
  var last = d.sheet.getLastRow();
  if (last < 2) return -1;
  var col = d.sheet.getRange(2, jorIdx + 1, last - 1, 1).getValues();
  for (var i = 0; i < col.length; i++) if (String(col[i][0]).trim() === String(jo).trim()) return i + 2;
  return -1;
}

/** What the Delivery tab says about this JO: is there a delivery record, who delivered, when, and which payment ref it already has. */
function piDeliveryInfo_(jo) {
  if (dmOn_()) return dmDeliveryInfo_(jo);
  var out = { exists: false, staff: '', when: '', ref: '' };
  try {
    var id = PropertiesService.getScriptProperties().getProperty('key');
    var hdr = (Sheets.Spreadsheets.Values.get(id, PI_TAB_DELIVERY + '!1:1').values || [[]])[0].map(piNorm_);
    var jorIdx = hdr.indexOf('jor'); if (jorIdx < 0) jorIdx = 0;
    var L = function (i) { return piColLetter_(i + 1); };
    var col = Sheets.Spreadsheets.Values.get(id, PI_TAB_DELIVERY + '!' + L(jorIdx) + '2:' + L(jorIdx)).values || [];
    var r = -1;
    for (var i = 0; i < col.length; i++) if (col[i][0] !== undefined && String(col[i][0]).trim() === String(jo).trim()) { r = i + 2; break; }
    if (r >= 0) {
      var row = (Sheets.Spreadsheets.Values.get(id, PI_TAB_DELIVERY + '!A' + r + ':' + L(hdr.length - 1) + r).values || [[]])[0];
      var at = function (name) { var k = hdr.indexOf(name); return k > -1 && row[k] !== undefined ? String(row[k]).trim() : ''; };
      out.exists = true;
      out.staff = at('deliverystaff');
      out.when = at('deliverytimestamp') || at('timestamp');
      out.ref = at('gcashinfo');
      out.paymentType = at('paymenttype');
    }
  } catch (e) { Logger.log('piDeliveryInfo_ error: ' + e); out.error = String(e); }
  // a payment saved in Supabase that the timer has not copied into the Delivery tab yet
  try {
    piSbWaitingForJo_(jo).forEach(function (w) {
      out.exists = true;
      if (!out.staff) out.staff = w.who || '';
      if (!out.ref && w.ref) out.ref = w.ref;
      if (!out.paymentType) out.paymentType = w.payment_type || '';
    });
  } catch (e2) { Logger.log('piDeliveryInfo_ sb ' + e2); }
  return out;
}

function piExistingRef_(jo) {
  if (dmOn_()) return dmExistingRef_(jo);
  try {
    var d = piDeliverySheet_();
    var row = piFindDeliveryRow_(d, jo);
    var idx = d.norm.indexOf('gcashinfo');
    if (row < 0 || idx < 0) return '';
    return String(d.sheet.getRange(row, idx + 1).getValue() || '').trim();
  } catch (e) { return ''; }
}

function piFlagText_(flags, type) {
  return flags.filter(function (f) { return f.type === type; }).map(function (f) { return f.text; }).join(' | ');
}

/** Writes one payment for one JO. Fills the JO's existing delivery row when it has no payment yet; otherwise adds a new row with the service type chosen on the upload. */
/** Puts the POS values of a JO into a new Delivery row object: Created Date, POS Amount, POS Name (what the old per-row formulas returned). */
/** Column M ("delivered, no request") as a value, what the old formula answered: "no request" for a Delivery JO that is not in PickupReq column N, else "". null if PickupReq cannot be read. */
function piNoRequestValue_(jo, serviceType) {
  try {
    if (String(serviceType || 'Delivery') !== 'Delivery') return '';
    var id = PropertiesService.getScriptProperties().getProperty('key');
    var vals = Sheets.Spreadsheets.Values.get(id, 'PickupReq!N:N', { valueRenderOption: 'UNFORMATTED_VALUE' }).values || [];
    var want = String(jo).replace(/^#/, '').trim();
    for (var i = 0; i < vals.length; i++) if (vals[i] && String(vals[i][0]).trim() === want) return '';
    return 'no request';
  } catch (e) { Logger.log('piNoRequestValue_ ' + e); return null; }
}
function piPosValuesInto_(base, jo) {
  try {
    var b = piJoBasic_(String(jo).replace(/^#/, '').trim());
    if (!b) return;
    if (b.posCreated !== '' && b.posCreated !== undefined) base.createddate = typeof b.posCreated === 'number' ? piSerialToDate_(b.posCreated) : b.posCreated;
    if (b.posAmount !== '' && b.posAmount !== undefined) base.posamount = b.posAmount;
    if (b.posName !== '' && b.posName !== undefined) base.posname = b.posName;
  } catch (e) { Logger.log('piPosValuesInto_ ' + e); }
}
function piWritePayment_(jo, customer, pay, flags, who, pictureUrls, note, extraComment, serviceType) {
  var d = piTime_('w_open', function () { return piDeliverySheet_(); });
  var sh = d.sheet, norm = d.norm;
  var col = function (name) { return norm.indexOf(name); };
  var row = piTime_('w_findrow', function () { return piFindDeliveryRow_(d, jo); });
  var refIdx = col('gcashinfo');
  var uid;

  var values = {
    paymenttype: pay.paymentType, gcashinfo: pay.ref, gcashtransamount: pay.amount || '',
    transactiondate: pay.transactionDate || '',
    amountmismatchflag: piFlagText_(flags, 'AmountMismatch'),
    dateanomalyflag: piFlagText_(flags, 'DateBeforeJO'),
    oldreceiptflag: piFlagText_(flags, 'OldReceipt'),
    toolname: PI_TOOL_NAME                       // also stamped on existing rows updated here
  };
  if (pay.noPay) values = { paymenttype: pay.paymentType, toolname: PI_TOOL_NAME };   // Cash / Unpaid: nothing else to write

  var existingRef = (row > 0 && refIdx > -1) ? String(sh.getRange(row, refIdx + 1).getValue() || '').trim() : '';
  if (row > 0 && (pay.noPay || existingRef === '' || existingRef === pay.ref || /^NOREF/i.test(existingRef))) {
    // fill the payment columns of the JO's existing row, leave everything else alone
    for (var k in values) {
      var idx = col(k);
      if (idx > -1) {
        var cell = sh.getRange(row, idx + 1);
        if (k === 'gcashinfo') cell.setNumberFormat('@');
        cell.setValue(values[k]);
      }
    }
    // the payment pictures go into the first free Picture columns of that row
    var mediaCols = ['media', 'media2', 'media3'].map(col).filter(function (i) { return i > -1; });
    var queue = pictureUrls.slice();
    mediaCols.forEach(function (i) {
      if (!queue.length) return;
      var c = sh.getRange(row, i + 1);
      if (String(c.getValue() || '').trim() === '') c.setValue(queue.shift());
    });
    // the staff note is added to the row's Comments
    var cmIdx = col('comments');
    var addText = ['Payment upload by ' + who + ' (Payment Inbox)', note ? 'Note: ' + note : '', extraComment || ''].filter(String).join('. ');
    if (cmIdx > -1) {
      var cc = sh.getRange(row, cmIdx + 1);
      var oldC = String(cc.getValue() || '').trim();
      cc.setValue(oldC ? oldC + ' | ' + addText : addText);
    }
    var uidIdx = col('uniqueid');
    uid = uidIdx > -1 ? sh.getRange(row, uidIdx + 1).getValue() : '';
    try { dsSyncRows([row]); } catch (eDs) { /* side-by-side copy never blocks a save */ }
    return { uid: String(uid), mode: 'updated row ' + row + (queue.length ? ' (' + queue.length + ' picture(s) did not fit, see PaymentInbox tab)' : '') };
  }

  // new row
  uid = 'UID-' + new Date().toISOString().replace(/[:.]/g, '-') + '-' + Math.floor(Math.random() * 10000);
  var base = {
    timestamp: new Date(), uniqueid: uid, jor: jo, customername: customer, servicetype: serviceType || 'Delivery',
    deliverystaff: who,
    comments: ['Payment upload by ' + who + ' (Payment Inbox)', note ? 'Note: ' + note : '', extraComment || ''].filter(String).join('. '),
    media: pictureUrls[0] || '', media2: pictureUrls[1] || '', media3: pictureUrls[2] || ''
  };
  for (var key in values) base[key] = values[key];
  piTime_('w_posvalues', function () { piPosValuesInto_(base, jo); });
  var noReq = piTime_('w_norequest', function () { return piNoRequestValue_(jo, base.servicetype); });          // column M as a plain value: no formula to recalculate; null = could not read, formula is used instead
  if (noReq !== null) base.deliverednorequest = noReq;
  var rowData = d.headers.map(function (h, i) { return base[norm[i]] !== undefined ? base[norm[i]] : ''; });
  var dest = piTime_('w_lastrow', function () { return sh.getLastRow() + 1; });
  // The ref stays text without a separate setNumberFormat call (that one call alone took 35-45 s on this sheet): a leading apostrophe makes Sheets keep digits as text.
  if (refIdx > -1 && typeof rowData[refIdx] === 'string' && /^[0-9.eE+\-]+$/.test(rowData[refIdx])) rowData[refIdx] = "'" + rowData[refIdx];
  piTime_('w_setvalues', function () { sh.getRange(dest, 1, 1, rowData.length).setValues([rowData]); });
  piTime_('w_flush', function () { SpreadsheetApp.flush(); });

  var dnr = col('deliverednorequest');
  var tFormulas = Date.now();
  if (dnr > -1 && noReq === null) sh.getRange(dest, dnr + 1).setFormula('=IF(K' + dest + '="Delivery",IF(COUNTIFS(PickupReq!N:N,A' + dest + ')=0,"no request",""),"")');
  // Created Date (Q), POS Amount (R) and POS Name (S) are plain values now (piPosValuesInto_), no formula is copied down.
  ['createddate', 'posamount'].forEach(function (name) {
    var ci = col(name);
    if (ci > -1 && dest > 2) {
      try { sh.getRange(dest - 1, ci + 1).copyTo(sh.getRange(dest, ci + 1), SpreadsheetApp.CopyPasteType.PASTE_FORMAT, false); } catch (ef) { /* keep default format */ }
    }
  });
  PI_TIMES.w_formulas = (PI_TIMES.w_formulas || 0) + (Date.now() - tFormulas);
  try { dsSyncRows([dest]); } catch (eDs) { /* side-by-side copy never blocks a save */ }
  return { uid: uid, mode: 'new row ' + dest };
}


// ------------------------------------------------------------------
//  Associate more JOs BEFORE confirming (payment bigger than the JO)
//  Candidate rule = the Payments Portal's: the customer's JOs that POS still marks [UNPAID] (LavarPOSRaw "Unreported" AA:AG,
//  corrected customer names), minus any JO already saved in the portal's Payments tab (cols D and T, same as checkJODuplicate).
// ------------------------------------------------------------------
var PI_POS_RAW_ID = '1PHoO3BshSXkv7ExXPiT3DfpTLADzCbSp3Aa0qkZT8W0';
var PI_FREEBIE_ID = '1lgYM5Vi5Atkn2mB28ONnvWVXzNNBTOkCrD2OeSec-bA';

function piNormName_(s) { return String(s == null ? '' : s).replace(/\s+/g, ' ').trim().toLowerCase(); }

/** [{jo, customer, total, date}] of every JO POS still marks [UNPAID], for names in nameSet. */
function piUnpaidInPosFor_(nameSet) {
  var sh = SpreadsheetApp.openById(PI_POS_RAW_ID).getSheetByName('Unreported');
  var last = sh.getLastRow();
  var out = [];
  if (last < 2) return out;
  var vals = sh.getRange(2, 27, last - 1, 7).getValues();      // AA .. AG: Date, JOR, Customer, Total, Method, Date paid, Reported
  for (var i = 0; i < vals.length; i++) {
    var r = vals[i];
    var jo = String(r[1] == null ? '' : r[1]).trim().replace(/^#/, '');
    if (!jo || !/^\[?\s*unpaid\s*\]?$/i.test(String(r[5] == null ? '' : r[5]).trim())) continue;
    if (!nameSet[piNormName_(r[2])]) continue;
    var d = r[0];
    out.push({ jo: jo, customer: String(r[2] || '').trim(), total: parseFloat(String(r[3]).replace(/[^0-9.\-]/g, '')) || 0,
      date: d instanceof Date ? Utilities.formatDate(d, 'Asia/Manila', 'MM/dd/yyyy') : String(d || ''), ts: d instanceof Date ? d.getTime() : 0 });
  }
  out.sort(function (a, b) { return b.ts - a.ts; });
  return out;
}

/**
 * Same as the Payments Portal "Select" modal (filterJORows_): JOs POS still marks [UNPAID], plus JOs POS marked PAID in the last
 * paidMonths months. matchFn(row) picks the rows. Rows: {jo, customer, total, date, status 'UNPAID'|'PAID', paidDate, reported, ts, paidTs}.
 */
function piPosRows_(matchFn, paidMonths, limit) {
  var app = piAppJoRows_(matchFn, paidMonths, limit);
  if (app) return app;
  PI_JO_SOURCE = { src: 'pos', at: '' };
  var sh = SpreadsheetApp.openById(PI_POS_RAW_ID).getSheetByName('Unreported');
  var last = sh.getLastRow(), out = [];
  if (last < 2) return out;
  var cutoff = 0;
  if (paidMonths > 0) { var c = new Date(); c.setMonth(c.getMonth() - paidMonths); cutoff = c.getTime(); }
  var vals = sh.getRange(2, 27, last - 1, 7).getValues();
  for (var i = 0; i < vals.length; i++) {
    var r = vals[i];
    var jo = String(r[1] == null ? '' : r[1]).trim().replace(/^#/, '');
    if (!jo || !piIsJo_(jo)) continue;      // skip junk cells in the Unreported sheet that are not JO numbers
    var paid = r[5], unpaid = /^\[?\s*unpaid\s*\]?$/i.test(String(paid == null ? '' : paid).trim());
    var paidTs = 0;
    if (paid instanceof Date) paidTs = paid.getTime();
    else if (!unpaid && String(paid == null ? '' : paid).trim()) {
      var ps = String(paid).trim(), dm = ps.match(/(\d{1,2}[\/\-]\d{1,2}[\/\-]\d{2,4}|\d{4}[\/\-]\d{1,2}[\/\-]\d{1,2})/);
      var pt = Date.parse(dm ? dm[0] : ps); if (!isNaN(pt)) paidTs = pt;
    }
    if (!unpaid && !(cutoff && paidTs >= cutoff)) continue;
    var row = { jo: jo, customer: String(r[2] || '').trim(), total: parseFloat(String(r[3]).replace(/[^0-9.\-]/g, '')) || 0,
      date: r[0] instanceof Date ? Utilities.formatDate(r[0], 'Asia/Manila', 'MM/dd/yyyy') : String(r[0] || ''), ts: r[0] instanceof Date ? r[0].getTime() : 0,
      status: unpaid ? 'UNPAID' : 'PAID', paidTs: paidTs,
      paidDate: paidTs ? Utilities.formatDate(new Date(paidTs), 'Asia/Manila', 'yyyy-MM-dd') : '', reported: String(r[6] == null ? '' : r[6]).trim() };
    if (matchFn(row)) out.push(row);
  }
  out.sort(function (a, b) { return a.status !== b.status ? (a.status === 'UNPAID' ? -1 : 1) : (a.status === 'UNPAID' ? b.ts - a.ts : b.paidTs - a.paidTs); });
  return limit ? out.slice(0, limit) : out;
}

/** The raw POS names that the CorrectedNames table maps to this (corrected) customer, plus the name itself. */
function piNamesFor_(customer) {
  var target = piNormName_(customer), set = {};
  set[target] = true;
  try {
    var sh = SpreadsheetApp.openById(PI_FREEBIE_ID).getSheetByName('CorrectedNames');
    if (sh && sh.getLastRow() >= 1) {
      sh.getRange(1, 2, sh.getLastRow(), 2).getValues().forEach(function (r) {
        if (piNormName_(r[1]) === target) set[piNormName_(r[0])] = true;
      });
    }
  } catch (e) { Logger.log('piNamesFor_ ' + e); }
  return set;
}

/** JOs already saved in the Payments Portal (Payments tab, JO# in column D for standard and column T for new load). */
function piPortalPaidSet_() {
  var sh = SpreadsheetApp.openById(PI_PORTAL_FILE_ID).getSheetByName('Payments');
  var set = {};
  if (!sh) return set;
  var last = sh.getLastRow();
  if (last < 2) return set;
  [4, 20].forEach(function (col) {
    sh.getRange(2, col, last - 1, 1).getValues().forEach(function (r) { var v = String(r[0] == null ? '' : r[0]).trim().toLowerCase(); if (v) set[v] = true; });
  });
  return set;
}

/** JO -> payment ref already on its Delivery tab row (only JOs that have one). */
function piDeliveryRefMap_() {
  if (dmOn_()) return dmRefMap_();
  var map = {};
  try {
    var id = PropertiesService.getScriptProperties().getProperty('key');
    var hdr = (Sheets.Spreadsheets.Values.get(id, PI_TAB_DELIVERY + '!1:1').values || [[]])[0].map(piNorm_);
    var j = hdr.indexOf('jor'), g = hdr.indexOf('gcashinfo');
    if (j < 0 || g < 0) return map;
    var from = Math.min(j, g), to = Math.max(j, g);
    var rows = Sheets.Spreadsheets.Values.get(id, PI_TAB_DELIVERY + '!' + piColLetter_(from + 1) + '2:' + piColLetter_(to + 1)).values || [];
    rows.forEach(function (r) {
      var jo = String(r[j - from] == null ? '' : r[j - from]).trim(), ref = String(r[g - from] == null ? '' : r[g - from]).trim();
      if (jo && ref && !/^NOREF/i.test(ref)) map[jo] = ref;
    });
  } catch (e) { Logger.log('piDeliveryRefMap_ ' + e); }
  try { piSbRefMap_(map); } catch (e2) { Logger.log('piDeliveryRefMap_ sb ' + e2); }
  return map;
}

/** JOs whose own Delivery row already holds a payment screenshot. */
function piDeliveryPicSet_() {
  if (dmOn_()) return dmPicSet_();
  var set = {};
  try {
    var id = PropertiesService.getScriptProperties().getProperty('key');
    var hdr = (Sheets.Spreadsheets.Values.get(id, PI_TAB_DELIVERY + '!1:1').values || [[]])[0].map(piNorm_);
    var j = hdr.indexOf('jor'), mc = ['media', 'media2', 'media3'].map(function (n) { return hdr.indexOf(n); }).filter(function (i) { return i > -1; });
    if (j < 0 || !mc.length) return set;
    var from = Math.min.apply(null, mc.concat([j])), to = Math.max.apply(null, mc.concat([j]));
    var rows = Sheets.Spreadsheets.Values.get(id, PI_TAB_DELIVERY + '!' + piColLetter_(from + 1) + '2:' + piColLetter_(to + 1)).values || [];
    rows.forEach(function (r) {
      var jo = String(r[j - from] == null ? '' : r[j - from]).trim();
      if (jo && mc.some(function (i) { return String(r[i - from] == null ? '' : r[i - from]).trim() !== ''; })) set[jo] = true;
    });
  } catch (e) { Logger.log('piDeliveryPicSet_ ' + e); }
  return set;
}

/** JOs already linked to another payment upload (ExtraJOs of any other upload that is not deleted or rejected). */
function piAssociatedElsewhere_(thisMsgId) {
  var set = {};
  piReadAll_(PI_TAB_MSGS, PI_MSG_HEADERS).rows.forEach(function (m) {
    if (m.Kind !== 'upload' || String(m.MsgID) === String(thisMsgId) || ['Deleted', 'Rejected', 'Failed'].indexOf(String(m.Status)) > -1) return;
    piParseJos_(m.ExtraJOs).forEach(function (jo) { set[jo] = String(m.MsgID); });
  });
  return set;
}

/** Why a JO cannot be ticked ('' = it can). A JO paid in POS stays paid there; it can be linked to this payment only when nothing else claims it. */
function piAssocBlockReason_(x, ctx) {
  var jo = String(x.jo), lo = jo.toLowerCase();
  if (x.status === 'PAID') {
    if (ctx.portal[lo]) return 'Reported in the Payments Portal';   // Payments tab of LavarPaymentsFile only (col D / T), not the POS Reported column
  } else if (ctx.portal[lo]) return 'Already paid in the Payments Portal';
  if (ctx.refs[jo]) return 'Already has payment ref ' + ctx.refs[jo];
  if (x.status === 'PAID' && ctx.pics[jo]) return 'Has a delivery screenshot';
  if (ctx.assoc[jo]) return 'Already associated with another payment';
  return '';
}

/** The staff member's own upload that is not saved yet and was read as a real payment. */
function piAssocPreTarget_(p, sess) {
  var m = piReadAll_(PI_TAB_MSGS, PI_MSG_HEADERS).rows.filter(function (x) { return String(x.MsgID) === String(p.uploadId) && x.Kind === 'upload'; })[0];
  if (!m) return { error: 'Upload not found.' };
  var chat = piReadAll_(PI_TAB_CHATS, PI_CHAT_HEADERS).rows.filter(function (c) { return String(c.ChatID) === String(m.ChatID); })[0];
  if (!chat || (String(chat.StartedBy) !== String(sess.name) && sess.userType !== 'admin') || String(chat.Status) === 'Deleted') return { error: 'Upload not found.' };
  if (['ReadyToConfirm', 'NeedsReview'].indexOf(String(m.Status)) < 0) return { error: 'JOs can be associated only while the upload is waiting to be confirmed.' };
  var pay = null; try { pay = (JSON.parse(m.Payments || '[]'))[0]; } catch (e) { /* ignore */ }
  if (!pay || pay.noPay) return { error: 'This upload has no payment amount to cover.' };
  return { m: m, chat: chat, pay: pay, customer: String(m.Customer || chat.Customer || '') };
}

var PI_ASSOC_PAID_MONTHS = 12;     // paid-in-POS JOs listed in the Associate window (Willmar 2026-12-30)

function piAssocPreCandidates_(t, q) {
  var own = piParseJos_(t.m.JOs);
  var text = piNormName_(q), exact = !text || text === piNormName_(t.customer);
  var matchFn;
  if (exact) { var names = piNamesFor_(t.customer); matchFn = function (x) { return !!names[piNormName_(x.customer)]; }; }
  else {
    var raw = {};
    try {
      var sh = SpreadsheetApp.openById(PI_FREEBIE_ID).getSheetByName('CorrectedNames');
      if (sh && sh.getLastRow() >= 1) sh.getRange(1, 2, sh.getLastRow(), 2).getValues().forEach(function (r) { if (piNormName_(r[1]).indexOf(text) > -1) raw[piNormName_(r[0])] = true; });
    } catch (e) { Logger.log('piAssocPreCandidates_ ' + e); }
    matchFn = function (x) { var cn = piNormName_(x.customer); return cn.indexOf(text) > -1 || raw[cn] === true || x.jo.toLowerCase().indexOf(text) > -1; };
  }
  var rows = piPosRows_(matchFn, PI_ASSOC_PAID_MONTHS, exact ? 0 : 300);
  var ctx = { portal: piPortalPaidSet_(), refs: piDeliveryRefMap_(), pics: piDeliveryPicSet_(), assoc: piAssociatedElsewhere_(t.m.MsgID) };
  return rows.filter(function (x) { return own.indexOf(x.jo) < 0; }).map(function (x) {
    var blocked = piAssocBlockReason_(x, ctx);
    return { jor: x.jo, customer: x.customer, totalAmount: x.total, date: x.date, status: x.status, paidDate: x.paidDate, reported: x.reported, blocked: blocked };
  });
}

/** "Check again": reads and checks an unconfirmed upload once more under the current rules (keeps its associated JOs). */
function piRecheck_(p, sess) {
  var lock = LockService.getScriptLock();
  lock.waitLock(30000);
  PI_LOCK_HELD = true;
  try {
    var t = piAssocPreTarget_(p, sess);
    if (t.error) return { result: 'error', error: t.error };
    var msgs = piReadAll_(PI_TAB_MSGS, PI_MSG_HEADERS);
    var m = msgs.rows.filter(function (x) { return String(x.MsgID) === String(t.m.MsgID); })[0];
    if (['ReadyToConfirm', 'NeedsReview'].indexOf(String(m.Status)) < 0) return { result: 'error', error: 'This upload is ' + m.Status + ' now.' };
    var now = piNowIso_();
    piUpdateCells_(msgs.sheet, PI_MSG_HEADERS, m._row, { Status: 'Queued', Attempts: 0, LastError: '', Flags: '', Payments: '', ReviewNote: '' });
    piAppendMsg_({ MsgID: piNewId_('S'), ChatID: m.ChatID, Time: now, Sender: 'System', Kind: 'system', Text: sess.name + ' asked to check this upload again…', JOs: m.JOs });
    var chats = piReadAll_(PI_TAB_CHATS, PI_CHAT_HEADERS);
    var c = chats.rows.filter(function (x) { return String(x.ChatID) === String(m.ChatID); })[0];
    if (c) piUpdateCells_(chats.sheet, PI_CHAT_HEADERS, c._row, { LastActivity: now, Status: 'Queued', LastText: 'Checking again' });
    piScheduleRun_(60);
    return { result: 'success' };
  } finally {
    PI_LOCK_HELD = false;
    lock.releaseLock();
  }
}

/** Same checks as the list, but for exactly these JOs (any customer: the user may have searched another name). */
function piAssocPreCandidatesFor_(t, wantSet) {
  var own = piParseJos_(t.m.JOs);
  var rows = piPosRows_(function (x) { return wantSet[x.jo] === true; }, PI_ASSOC_PAID_MONTHS, 0);
  var ctx = { portal: piPortalPaidSet_(), refs: piDeliveryRefMap_(), pics: piDeliveryPicSet_(), assoc: piAssociatedElsewhere_(t.m.MsgID) };
  return rows.filter(function (x) { return own.indexOf(x.jo) < 0; }).map(function (x) {
    var blocked = piAssocBlockReason_(x, ctx);
    return { jor: x.jo, blocked: blocked };
  });
}

function piAssocPreList_(p, sess) {
  var t = piAssocPreTarget_(p, sess);
  if (t.error) return { result: 'error', error: t.error };
  var own = piParseJos_(t.m.JOs), joTotal = 0;
  own.forEach(function (jo) { var b = piJoBasic_(jo); if (b) joTotal += b.amount || 0; });
  var items = piAssocPreCandidates_(t, p.q);
  return { result: 'success', ref: t.pay.ref, scanned: t.pay.amount, joAmount: joTotal, customer: t.customer,
    picked: piParseJos_(t.m.ExtraJOs), items: items, dataSource: PI_JO_SOURCE.src, dataAt: PI_JO_SOURCE.at };
}

/** Saves the ticked JOs on the upload (attached when it is confirmed) and reads/checks the upload again. */
function piAssocPreSave_(p, sess) {
  var lock = LockService.getScriptLock();
  lock.waitLock(30000);
  PI_LOCK_HELD = true;
  try {
    var t = piAssocPreTarget_(p, sess);
    if (t.error) return { result: 'error', error: t.error };
    var want = piParseJos_(p.jos), wantSet = {}; want.forEach(function (j) { wantSet[j] = true; });
    var cands = want.length ? piAssocPreCandidatesFor_(t, wantSet) : [];
    var allowed = cands.filter(function (x) { return !x.blocked; }).map(function (x) { return String(x.jor); });
    var picked = want.filter(function (j) { return piIsJo_(j) && allowed.indexOf(j) > -1; });
    var msgs = piReadAll_(PI_TAB_MSGS, PI_MSG_HEADERS);
    var m = msgs.rows.filter(function (x) { return String(x.MsgID) === String(t.m.MsgID); })[0];
    if (['ReadyToConfirm', 'NeedsReview'].indexOf(String(m.Status)) < 0) return { result: 'error', error: 'This upload is ' + m.Status + ' now.' };
    var now = piNowIso_();
    piUpdateCells_(msgs.sheet, PI_MSG_HEADERS, m._row, { ExtraJOs: picked.join(','), Status: 'Queued', Attempts: 0, LastError: '', Flags: '', Payments: '', ReviewNote: '' });
    piAppendMsg_({ MsgID: piNewId_('S'), ChatID: m.ChatID, Time: now, Sender: 'System', Kind: 'system',
      Text: sess.name + (picked.length ? ' associated JO ' + picked.join(', ') + ' with this payment. Checking again…' : ' removed the associated JOs. Checking again…'), JOs: m.JOs });
    var chats = piReadAll_(PI_TAB_CHATS, PI_CHAT_HEADERS);
    var c = chats.rows.filter(function (x) { return String(x.ChatID) === String(m.ChatID); })[0];
    if (c) piUpdateCells_(chats.sheet, PI_CHAT_HEADERS, c._row, { LastActivity: now, Status: 'Queued', LastText: 'JOs associated, checking again' });
    piScheduleRun_(60);
    return { result: 'success', picked: picked };
  } finally {
    PI_LOCK_HELD = false;
    lock.releaseLock();
  }
}

/** The staff member's own saved upload whose payment can be attached to more JOs. */
function piAssocTarget_(p, sess) {
  var m = piReadAll_(PI_TAB_MSGS, PI_MSG_HEADERS).rows.filter(function (x) { return String(x.MsgID) === String(p.uploadId) && x.Kind === 'upload'; })[0];
  if (!m) return { error: 'Upload not found.' };
  var chat = piReadAll_(PI_TAB_CHATS, PI_CHAT_HEADERS).rows.filter(function (c) { return String(c.ChatID) === String(m.ChatID); })[0];
  if (!chat || (String(chat.StartedBy) !== String(sess.name) && sess.userType !== 'admin') || String(chat.Status) === 'Deleted') return { error: 'Upload not found.' };
  if (m.Status !== 'Saved') return { error: 'Confirm and save this payment first.' };
  var pay = null; try { pay = (JSON.parse(m.Payments || '[]'))[0]; } catch (e) { /* ignore */ }
  if (!pay || !pay.ref || /^NOREF/i.test(pay.ref)) return { error: 'This payment has no reference number to attach.' };
  return { m: m, ref: pay.ref, amount: pay.amount, customer: String(m.Customer || chat.Customer || '') };
}

/** Same customer's JOs that were delivered and have no payment yet (the same list delivery.html uses). */
function piAssocCandidates_(t) {
  var url = PI_LOOKUP_URL + '?action=searchJOsForModal&mode=customerBlank&customerName=' + encodeURIComponent(t.customer);
  var d = JSON.parse(UrlFetchApp.fetch(url, { muteHttpExceptions: true }).getContentText());
  if (d.result !== 'success') throw new Error(d.message || 'Could not load the customer\'s JOs.');
  var here = piParseJos_(t.m.JOs);
  return (d.data || []).filter(function (x) { return here.indexOf(String(x.jor)) < 0; });
}

function piAssocList_(p, sess) {
  var t = piAssocTarget_(p, sess);
  if (t.error) return { result: 'error', error: t.error };
  var jo = piJoBasic_(piParseJos_(t.m.JOs)[0]);
  var items = piAssocCandidates_(t).map(function (x) {
    return { jor: String(x.jor), customerName: x.customerName, totalAmount: x.totalAmount, jocreatedDate: x.jocreatedDate };
  });
  return { result: 'success', ref: t.ref, scanned: t.amount, joAmount: jo ? jo.amount : null, customer: t.customer, items: items };
}

function piAssocSave_(p, sess) {
  var lock = LockService.getScriptLock();
  lock.waitLock(30000);
  PI_LOCK_HELD = true;
  try {
    var t = piAssocTarget_(p, sess);
    if (t.error) return { result: 'error', error: t.error };
    var allowed = piAssocCandidates_(t).map(function (x) { return String(x.jor); });
    var picked = piParseJos_(p.jos).filter(function (j) { return allowed.indexOf(j) > -1; });
    if (!picked.length) return { result: 'error', error: 'None of those JOs can be attached.' };
    var ok = [], bad = [];
    picked.forEach(function (j) { var e = piAssociate_(t.ref, j); if (e) bad.push(e); else ok.push(j); });
    var now = piNowIso_();
    if (ok.length) piAppendMsg_({ MsgID: piNewId_('S'), ChatID: t.m.ChatID, Time: now, Sender: 'System', Kind: 'system',
      Text: sess.name + ' attached ref ' + t.ref + ' to JO ' + ok.join(', ') + '.' + (bad.length ? '\n\u26a0 Could not attach: ' + bad.join('; ') : ''), JOs: t.m.JOs });
    var chats = piReadAll_(PI_TAB_CHATS, PI_CHAT_HEADERS);
    var c = chats.rows.filter(function (x) { return String(x.ChatID) === String(t.m.ChatID); })[0];
    if (c) piUpdateCells_(chats.sheet, PI_CHAT_HEADERS, c._row, { LastActivity: now });
    return { result: bad.length && !ok.length ? 'error' : 'success', error: bad.join('; '), attached: ok };
  } finally {
    PI_LOCK_HELD = false;
    lock.releaseLock();
  }
}

/** Fast duplicate-ref check for Confirm: reads only the JOR and ref columns of the Delivery tab (a few seconds), instead of the
 *  lookup web app that reads the whole tab. Same answer shape as piDupCheck_. Falls back to piDupCheck_ when the read fails. */
function piDupCheckFast_(ref, ownJos) {
  if (!ref || ref === '000000') return null;
  if (dmOn_()) return dmDupCheck_(ref, ownJos);
  var sbDup = piSbDupRef_(ref, ownJos);        // a save that is still waiting to be copied into the Delivery tab
  if (sbDup) return sbDup;
  try {
    var id = PropertiesService.getScriptProperties().getProperty('key');
    var hdr = (Sheets.Spreadsheets.Values.get(id, PI_TAB_DELIVERY + '!1:1').values || [[]])[0].map(piNorm_);
    var j = hdr.indexOf('jor'), g = hdr.indexOf('gcashinfo');
    if (j < 0 || g < 0) return piDupCheck_(ref, ownJos);
    var from = Math.min(j, g), to = Math.max(j, g);
    var rows = Sheets.Spreadsheets.Values.get(id, PI_TAB_DELIVERY + '!' + piColLetter_(from + 1) + '2:' + piColLetter_(to + 1)).values || [];
    var want = String(ref).trim().toLowerCase();
    var own = (ownJos || []).map(function (x) { return String(x).replace(/^#/, '').trim().toLowerCase(); });
    for (var i = 0; i < rows.length; i++) {
      var r = rows[i];
      var rf = String(r[g - from] == null ? '' : r[g - from]).trim().toLowerCase();
      if (!rf || rf !== want) continue;
      var jo = String(r[j - from] == null ? '' : r[j - from]).replace(/^#/, '').trim();
      if (jo && own.indexOf(jo.toLowerCase()) < 0) return { jor: jo, customer: '' };
    }
    return null;
  } catch (e) {
    Logger.log('piDupCheckFast_ ' + e);
    return piDupCheck_(ref, ownJos);
  }
}
/** Gives the ref to the Delivery row of each JO in one pass (JOs typed together). Replaces one slow lookup web app call per JO.
 *  Returns a list of problem texts (empty = all attached). A JO with no Delivery row, or a different ref already, is reported. */
function piAttachRefs_(ref, jos) {
  var problems = [];
  try {
    var d = piDeliverySheet_();
    var sh = d.sheet, jorIdx = d.norm.indexOf('jor'), g = d.norm.indexOf('gcashinfo');
    if (jorIdx < 0) jorIdx = 0;
    if (g < 0) return jos.map(function (x) { return 'JO ' + x + ': no ref column'; });
    var last = sh.getLastRow();
    var jorCol = last >= 2 ? sh.getRange(2, jorIdx + 1, last - 1, 1).getValues() : [];
    var refCol = last >= 2 ? sh.getRange(2, g + 1, last - 1, 1).getValues() : [];
    jos.forEach(function (jo) {
      var row = -1;
      for (var i = 0; i < jorCol.length; i++) if (String(jorCol[i][0]).trim() === String(jo).trim()) { row = i; break; }
      if (row < 0) { problems.push('JO ' + jo + ': Target JO# ' + jo + ' not found in the Delivery tab'); return; }
      var cur = String(refCol[row][0] == null ? '' : refCol[row][0]).trim();
      if (cur === ref) return;
      if (cur !== '' && !/^NOREF/i.test(cur)) { problems.push('JO ' + jo + ': already has ref ' + cur); return; }
      var cell = sh.getRange(row + 2, g + 1);
      cell.setNumberFormat('@');
      cell.setValue(ref);
      try { dsSyncRows([row + 2]); } catch (eDs) { /* side-by-side copy never blocks a save */ }
    });
  } catch (e) { problems.push('could not attach: ' + e); }
  return problems;
}
function piAssociate_(ref, jo) {
  try {
    var r = UrlFetchApp.fetch(PI_LOOKUP_URL + '?action=associateGcash&lookupGcashRef=' + encodeURIComponent(ref) + '&lookupJoNum=' + encodeURIComponent(jo), { muteHttpExceptions: true });
    var d = JSON.parse(r.getContentText());
    return d.result === 'success' ? '' : ('JO ' + jo + ': ' + (d.message || 'could not attach'));
  } catch (e) { return 'JO ' + jo + ': ' + e; }
}

/** Saves a confirmed / approved upload. Returns { ok, text }. Caller must hold the script lock. */
function piSave_(sh, m, who, viaReview) {
  if (dmOn_()) return dmSaveUpload_(sh, m, who, viaReview);      // one direction: Supabase first (DeliveryMain.js)
  var payments = JSON.parse(m.Payments || '[]');
  var flags = JSON.parse(m.Flags || '[]');
  piHealExtraJos_(sh, m);                          // a list Sheets turned into a number is restored before anything is attached
  var jos = piParseJos_(m.JOs);
  if (!payments.length) return { ok: false, text: 'Nothing to save.' };
  var saveStart = Date.now();

  // last duplicate check right before saving (skipped for an approved review)
  if (!viaReview && !payments[0].noPay && !PI_APP_CALL) {      // the shop app call just checked the ref seconds ago
    for (var i = 0; i < payments.length; i++) {
      var dup = piTime_('dupcheck_fast', function () { return piDupCheckFast_(payments[i].ref, jos); });
      if (dup) return { ok: false, text: 'Ref ' + payments[i].ref + ' was just used on JO ' + dup.jor + '. Upload not allowed. Nothing was saved.', review: true };
    }
  }
  var fileIds = String(m.PictureIDs).split(',').filter(String);
  var pictureUrls = fileIds.map(function (id) { return 'https://drive.google.com/file/d/' + id + '/view'; });
  var uids = [], lines = [], problems = [];
  var primary = jos[0];
  var customer = String(m.Customer || '');

  var svc = PI_SERVICE_TYPES.indexOf(String(m.ServiceType)) > -1 ? String(m.ServiceType) : 'Delivery';
  if (payments[0].noPay) {                       // Cash / Unpaid: one delivery row per JO, no reference
    jos.forEach(function (jo) {
      var cust = customer;
      if (jo !== primary) { try { var bi = piJoBasic_(jo); if (bi) cust = bi.customer; } catch (e) { /* keep */ } }
      var r0 = piWritePayment_(jo, cust, payments[0], flags, who, pictureUrls, String(m.Note || ''), viaReview ? 'approved by review' : '', svc);
      uids.push(r0.uid);
      lines.push('JO ' + jo + ' \u00b7 ' + piPayLabel_(payments[0].paymentType) + ' (' + r0.mode + ')');
    });
    return { ok: true, uid: uids.join(','), text: 'Saved.\n' + lines.join('\n') };
  }
  payments.forEach(function (pay, idx) {
    var r = piTime_('delivery_write', function () { return piWritePayment_(primary, customer, pay, flags, who, idx === 0 ? pictureUrls : (pictureUrls.slice(idx, idx + 1).length ? pictureUrls.slice(idx, idx + 1) : pictureUrls.slice(0, 1)),
      String(m.Note || ''), viaReview ? 'approved by review' : '', PI_SERVICE_TYPES.indexOf(String(m.ServiceType)) > -1 ? String(m.ServiceType) : 'Delivery'); });
    uids.push(r.uid);
    lines.push('JO ' + primary + ' · ' + pay.ref + ' · ' + piPeso_(pay.amount) + ' (' + r.mode + ')');
  });
  var portalPaidNow = null;
  // JOs of the same delivery (typed together): their Delivery row gets the ref, as before.
  var attachList = jos.slice(1);
  if (attachList.length) {
    if (portalPaidNow === null) portalPaidNow = piPortalPaidSet_();
    var attachProblems = piTime_('attach', function () { return piAttachRefs_(payments[0].ref, attachList); });
    attachList.forEach(function (x) {
      var bad = attachProblems.filter(function (t) { return t.indexOf('JO ' + x + ':') === 0; })[0];
      if (!bad) lines.push('JO ' + x + ' · ref ' + payments[0].ref + ' attached');
    });
    attachProblems.forEach(function (t) { problems.push(t); });
  }
  // JOs chosen in the Associate window: not written to the Delivery tab. The shop app reads them (appAssociationsSince / appAssociationsFor).
  var assoc = piParseJos_(m.ExtraJOs).filter(function (x) { return jos.indexOf(x) < 0 && piIsJo_(x); });
  if (assoc.length) {
    if (portalPaidNow === null) portalPaidNow = piPortalPaidSet_();
    var okA = assoc.filter(function (x) { return !portalPaidNow[String(x).toLowerCase()]; });
    assoc.filter(function (x) { return okA.indexOf(x) < 0; }).forEach(function (x) { problems.push('JO ' + x + ': already paid in the Payments Portal, not associated'); });
    if (okA.length) lines.push('Associated JOs (' + okA.length + '): ' + okA.join(', ') + ' · ref ' + payments[0].ref + ' · for the shop app');
  }
  return { ok: true, uid: uids.join(','), text: 'Saved.\n' + lines.join('\n') + (problems.length ? '\n\n⚠ Could not attach: ' + problems.join('; ') : '') };
}

// ------------------------------------------------------------------
//  Confirm / not right (staff) and review decisions (the admin)
// ------------------------------------------------------------------
function piConfirm_(p, sess) {
  PI_TIMES = {};
  var confirmT0 = Date.now();
  var lock = LockService.getScriptLock();
  piTime_('lock_wait', function () { lock.waitLock(30000); });
  PI_LOCK_HELD = true;
  try {
    var rows = piTime_('read_messages', function () { return piReadAll_(PI_TAB_MSGS, PI_MSG_HEADERS); });
    var m = rows.rows.filter(function (r) { return String(r.MsgID) === String(p.uploadId); })[0];
    if (!m || m.Kind !== 'upload') return { result: 'error', error: 'Upload not found.' };
    if (m.Status !== 'ReadyToConfirm') return { result: 'error', error: 'This upload is already ' + m.Status + '.' };
    var decision = String(p.decision || 'confirm');
    var now = piNowIso_();

    if (decision === 'reject') {
      var note = String(p.note || '').trim();
      piFinish_(rows.sheet, m, 'NeedsReview', sess.name + ' says this is not right' + (note ? ': ' + note : '.') + '\nIt was sent for review.', { ReviewNote: note });
      return { result: 'success', status: 'NeedsReview' };
    }

    // The slow part is the write to the Delivery tab (Google Sheets recalculates the tabs that read it, up to a minute).
    // So: check everything that can be checked fast, mark the upload Saved at once, and write the Delivery row in the background.
    var pre = piPreSaveCheck_(m);
    if (pre) {
      if (pre.review) piFinish_(rows.sheet, m, 'Rejected', pre.text, {});
      return { result: 'error', error: pre.text };
    }
    var onBehalf = sess.userType === 'admin' && String(m.Sender || '') && String(m.Sender) !== String(sess.name) ? ' for ' + m.Sender : '';
    var sumLines = [];
    try {
      var pays = JSON.parse(m.Payments || '[]'), josNow = piParseJos_(m.JOs);
      pays.forEach(function (pay) {
        sumLines.push('JO ' + josNow[0] + ' \u00b7 ' + (pay.noPay ? piPayLabel_(pay.paymentType) : pay.ref + ' \u00b7 ' + piPeso_(pay.amount)));
      });
    } catch (es) { sumLines = []; }
    if (dmOn_()) {                       // one direction: save to Supabase deliveries; the timer writes the Delivery tab (DeliveryMain.js)
      var dr = piTime_('dm_save', function () { return dmSaveUpload_(rows.sheet, m, sess.name, false); });
      if (dr.ok) {
        piFinish_(rows.sheet, m, 'Saved', dr.text + '\nConfirmed by ' + sess.name + onBehalf + '.\nSaved in the database. The Delivery tab copy follows within about 2 minutes.', { ConfirmedBy: sess.name, ConfirmedAt: now, DeliveryUID: dr.uid });
        return { result: 'success', status: 'Saved' };
      }
      if (dr.retry) {                    // Supabase is down: wait for it, never write the tab first
        dmQueueRetry_(m, sess.name);
        piFinish_(rows.sheet, m, 'Saving', 'The database did not answer. Your Confirm is kept and is retried every 2 minutes. This upload shows Saved when the database has it. Do not press Confirm again.', { ConfirmedBy: sess.name, ConfirmedAt: now });
        return { result: 'success', status: 'Saving' };
      }
      piFinish_(rows.sheet, m, 'Rejected', dr.text, {});
      return { result: 'error', error: dr.text };
    }
    var viaSb = false;
    if (piSbEnabled_()) {              // Supabase first: the timer copies it into the Delivery tab in a batch (SupabaseSaves.js)
      var sb = piTime_('sb_insert', function () { return piSbQueueSave_(rows.sheet, m, sess.name); });
      if (sb.dup) {
        var dtext = 'Ref ' + (JSON.parse(m.Payments || '[]')[0] || {}).ref + ' was just used on JO ' + sb.dup.jor + '. Upload not allowed. Nothing was saved.';
        piFinish_(rows.sheet, m, 'Rejected', dtext, {});
        return { result: 'error', error: dtext };
      }
      viaSb = !!sb.ok;
    }
    if (!viaSb) piQueueSave_({ id: String(m.MsgID), who: sess.name, at: Date.now() });      // no Supabase, or it failed: the old way
    piFinish_(rows.sheet, m, 'Saved', 'Saved.\n' + sumLines.join('\n') + '\nConfirmed by ' + sess.name + onBehalf + '.\n' + (viaSb ? 'The Delivery row is added to the Delivery tab within about 2 minutes. A message appears here when it is done.' : 'The Delivery row is being written, this can take up to a minute. A message appears here when it is done.'),
      { ConfirmedBy: sess.name, ConfirmedAt: now });
    return { result: 'success', status: 'Saved' };
  } finally {
    PI_LOCK_HELD = false;
    lock.releaseLock();
  }
}

// ------------------------------------------------------------------
//  Background Delivery write (Confirm answers at once, the row is written right after)
// ------------------------------------------------------------------
var PI_SAVE_QUEUE_KEY = 'pi_save_queue';

/** The fast checks of piSave_ (nothing to save, ref already used). Returns null when all is fine. */
function piPreSaveCheck_(m) {
  var payments = JSON.parse(m.Payments || '[]');
  if (!payments.length) return { text: 'Nothing to save.' };
  if (payments[0].noPay || PI_APP_CALL) return null;
  var jos = piParseJos_(m.JOs);
  for (var i = 0; i < payments.length; i++) {
    var dup = piDupCheckFast_(payments[i].ref, jos);
    if (dup) return { text: 'Ref ' + payments[i].ref + ' was just used on JO ' + dup.jor + '. Upload not allowed. Nothing was saved.', review: true };
  }
  return null;
}

function piReadSaveQueue_() {
  try { return JSON.parse(PropertiesService.getScriptProperties().getProperty(PI_SAVE_QUEUE_KEY) || '[]'); } catch (e) { return []; }
}
function piWriteSaveQueue_(q) {
  PropertiesService.getScriptProperties().setProperty(PI_SAVE_QUEUE_KEY, JSON.stringify(q));
}

/** Adds a save job (called with the script lock held) and makes sure a run is scheduled. */
function piQueueSave_(job) {
  var q = piReadSaveQueue_().filter(function (j) { return j.id !== job.id; });
  q.push(job);
  piWriteSaveQueue_(q);
  piScheduleSaves_(2);
}

/** Removes a finished job from the queue, under the script lock for a moment so a Confirm adding a job at the same time is not lost. */
function piDropSaveJob_(id) {
  var l = LockService.getScriptLock();
  l.waitLock(20000);
  try { piWriteSaveQueue_(piReadSaveQueue_().filter(function (j) { return j.id !== id; })); }
  finally { l.releaseLock(); }
}

function piScheduleSaves_(seconds) {
  var pending = ScriptApp.getProjectTriggers().some(function (t) { return t.getHandlerFunction() === 'piRunQueuedSaves'; });
  if (!pending) ScriptApp.newTrigger('piRunQueuedSaves').timeBased().after(seconds * 1000).create();
}

function piClearSaveTriggers_() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'piRunQueuedSaves') ScriptApp.deleteTrigger(t);
  });
}

/** Trigger handler: writes the Delivery rows of the Confirms that are waiting, one at a time. */
function piRunQueuedSaves() {
  piClearSaveTriggers_();
  // Its own lock (not the script lock): the Delivery write takes a minute or more, and the script lock would make every
  // other Confirm, upload and login wait ("lock timeout"). Chat updates below take the script lock only for a moment.
  var lock = LockService.getUserLock();
  try { lock.waitLock(5000); } catch (e) { piScheduleSaves_(10); return; }     // another run is writing: try again soon
  try {
    for (var guard = 0; guard < 5; guard++) {
      var q = piReadSaveQueue_();
      if (!q.length) break;
      var job = q[0];
      PI_TIMES = {};
      var t0 = Date.now();
      var res;
      var rows = piReadAll_(PI_TAB_MSGS, PI_MSG_HEADERS);
      var m = rows.rows.filter(function (r) { return String(r.MsgID) === String(job.id); })[0];
      if (m && String(m.Status) === 'Saved' && !String(m.DeliveryUID || '')) {
        try { res = piSave_(rows.sheet, m, job.who, false); }
        catch (err) { res = { ok: false, text: 'Error: ' + (err && err.message ? err.message : err) }; }
        var secs = Math.round((Date.now() - t0) / 1000);
        var tm = '\n(Delivery write took ' + secs + ' s' + Object.keys(PI_TIMES).map(function (k) { return ', ' + k + ' ' + Math.round(PI_TIMES[k] / 1000) + ' s'; }).join('') + ')';
        if (res.ok) {
          piUpdateCells_(rows.sheet, PI_MSG_HEADERS, m._row, { DeliveryUID: res.uid });
          piAppendMsg_({ MsgID: piNewId_('S'), ChatID: m.ChatID, Time: piNowIso_(), Sender: 'System', Kind: 'system', Text: res.text.replace(/^Saved\./, 'Delivery tab updated.') + tm, JOs: m.JOs, Status: 'Saved' });
        } else {
          piFinish_(rows.sheet, m, res.review ? 'Rejected' : 'ReadyToConfirm', 'The Delivery row was not written. ' + res.text + (res.review ? '' : '\nPlease press Confirm again.'), { ConfirmedBy: '', ConfirmedAt: '' });
        }
      }
      piDropSaveJob_(job.id);
    }
  } finally {
    lock.releaseLock();
  }
}


// ------------------------------------------------------------------
//  TESTING TOOL (admin only): undo a Confirm. Deletes the Delivery row that this Confirm created and puts the upload back to Confirm.
//  Only for a row this tool added itself in the last 6 hours (its unique id carries the time it was made). Never touches older rows.
// ------------------------------------------------------------------
function piUndoConfirm_(p, sess) {
  if (!sess || sess.userType !== 'admin') return { result: 'error', error: 'Only an admin can undo a confirm.' };
  var lock = LockService.getScriptLock();
  lock.waitLock(30000);
  var rows, m, uids;
  try {
    rows = piReadAll_(PI_TAB_MSGS, PI_MSG_HEADERS);
    m = rows.rows.filter(function (r) { return String(r.MsgID) === String(p.uploadId) && r.Kind === 'upload'; })[0];
    if (!m) return { result: 'error', error: 'Upload not found.' };
    if (String(m.Status) !== 'Saved') return { result: 'error', error: 'This upload is ' + m.Status + ', not Saved.' };
    var at = new Date(m.ConfirmedAt).getTime();
    if (!at || Date.now() - at > 6 * 3600 * 1000) return { result: 'error', error: 'Undo only works for a Confirm made in the last 6 hours.' };
    if (dmOn_()) {                                           // one direction: the rows this Confirm made are removed in Supabase, the timer removes them from the tab
      var dmU = dmUndo_(m);
      if (dmU.result === 'success') piFinish_(rows.sheet, m, 'ReadyToConfirm', 'Undone by ' + sess.name + ' (testing). The Delivery rows of this Confirm are removed. Please confirm again.', { DeliveryUID: '', ConfirmedBy: '', ConfirmedAt: '' });
      return dmU;
    }
    var sbUndo = piSbUndoWaiting_(m);       // still waiting in Supabase: just cancel it, nothing is in the sheet
    if (sbUndo) {
      if (sbUndo.result === 'success') piFinish_(rows.sheet, m, 'ReadyToConfirm', 'Undone by ' + sess.name + ' (testing). It had not reached the Delivery tab yet. Please confirm again.', { DeliveryUID: '', ConfirmedBy: '', ConfirmedAt: '' });
      return sbUndo;
    }
    if (piReadSaveQueue_().some(function (j) { return j.id === String(m.MsgID); })) return { result: 'error', error: 'The Delivery row is still being written. Wait for the "Delivery tab updated" line, then try again.' };
    uids = String(m.DeliveryUID || '').split(',').map(function (x) { return x.trim(); }).filter(String);
    if (!uids.length) return { result: 'error', error: 'This upload has no Delivery row to undo.' };
    // only rows this Confirm created: their unique id carries the time they were made
    for (var i = 0; i < uids.length; i++) {
      var mt = uids[i].match(/^UID-(\d{4})-(\d\d)-(\d\d)T(\d\d)-(\d\d)-(\d\d)-(\d+)Z/);
      var made = mt ? Date.UTC(+mt[1], +mt[2] - 1, +mt[3], +mt[4], +mt[5], +mt[6]) : 0;
      if (!made || made < at - 5 * 60000 || made > at + 30 * 60000) return { result: 'error', error: 'This Confirm filled an older Delivery row, not a new one. Undo it by hand in the sheet.' };
    }
    piUpdateCells_(rows.sheet, PI_MSG_HEADERS, m._row, { Status: 'Saving' });
  } finally {
    lock.releaseLock();
  }
  var deleted = [], missing = [];
  try {
    var d = piDeliverySheet_();
    var uidIdx = d.norm.indexOf('uniqueid');
    var jorIdx = d.norm.indexOf('jor'); if (jorIdx < 0) jorIdx = 0;
    var jos = piParseJos_(m.JOs);
    var last = d.sheet.getLastRow();
    var ids = d.sheet.getRange(2, uidIdx + 1, Math.max(last - 1, 1), 1).getValues();
    var found = [], foundUids = [];
    uids.forEach(function (u) {
      var row = -1;
      for (var k = ids.length - 1; k >= 0; k--) if (String(ids[k][0]).trim() === u) { row = k + 2; break; }
      if (row < 0) { missing.push(u); return; }
      var jor = String(d.sheet.getRange(row, jorIdx + 1).getValue()).replace(/^#/, '').replace(/\.0$/, '').trim();
      if (jos.indexOf(jor) < 0) { missing.push(u + ' (JO ' + jor + ' does not match)'); return; }
      found.push(row); foundUids.push(u);
    });
    found.sort(function (a, b) { return b - a; }).forEach(function (row) { d.sheet.deleteRow(row); deleted.push(row); });
    try { dsDeleteUids(foundUids); } catch (eDs) { /* side-by-side copy never blocks an undo */ }
  } catch (e) {
    piUpdateCells_(rows.sheet, PI_MSG_HEADERS, m._row, { Status: 'Saved' });
    return { result: 'error', error: 'Could not delete the Delivery row: ' + (e && e.message ? e.message : e) };
  }
  if (missing.length && !deleted.length) {
    piUpdateCells_(rows.sheet, PI_MSG_HEADERS, m._row, { Status: 'Saved' });
    return { result: 'error', error: 'The Delivery row was not found (' + missing.join('; ') + '). Nothing was changed.' };
  }
  piFinish_(rows.sheet, m, 'ReadyToConfirm', 'Undone by ' + sess.name + ' (testing). Delivery row ' + deleted.join(', ') + ' deleted. Please confirm again.' + (missing.length ? '\nNot found: ' + missing.join('; ') : ''), { DeliveryUID: '', ConfirmedBy: '', ConfirmedAt: '' });
  return { result: 'success', deleted: deleted };
}

var PI_PORTAL_FILE_ID = '1Z5AYTJe6GH0V5zF2-l0E48Oy9dwDezuVv-KTPc8GdH8';   // LavarPaymentsFile (Payments Portal data)

/** Shared secret between this script and the Payments Portal: LavarPaymentsFile tab "InboxAdminKey", cell A2. Created on first use. */
function piAdminSecret_(create) {
  var ss = SpreadsheetApp.openById(PI_PORTAL_FILE_ID);
  var sh = ss.getSheetByName('InboxAdminKey');
  if (!sh) {
    if (!create) return '';
    sh = ss.insertSheet('InboxAdminKey');
    sh.getRange('A1').setValue('Secret used by the Payments Portal to approve Payment Inbox uploads. Do not share.');
  }
  var v = String(sh.getRange('A2').getValue() || '').trim();
  if (!v && create) { v = Utilities.getUuid() + Utilities.getUuid(); sh.getRange('A2').setValue(v); }
  return v;
}

function piAdminOk_(p) {
  var key = piAdminSecret_(false);
  return !!key && String(p.adminKey || '') === key;
}

/** Used by the Payments Portal review list. Needs Script Property INBOX_ADMIN_KEY (same value in the Portal). */
function piAdminList_(p) {
  if (!piAdminOk_(p)) return { result: 'error', error: 'Not allowed.' };
  var all = piReadAll_(PI_TAB_MSGS, PI_MSG_HEADERS).rows.filter(function (m) {
    if (m.Kind !== 'upload') return false;
    if (m.Status === 'NeedsReview' || m.Status === 'Failed') return true;
    if (m.Status === 'ReadyToConfirm') { try { return JSON.parse(m.Flags || '[]').some(function (f) { return f.type === 'NotConfirmed'; }); } catch (e) { return false; } }
    return false;
  });
  var lastSystem = {};
  piReadAll_(PI_TAB_MSGS, PI_MSG_HEADERS).rows.forEach(function (m) { if (m.Kind === 'system') lastSystem[String(m.ChatID)] = m.Text; });
  return { result: 'success', items: all.map(function (m) {
    var o = piMsgOut_(m); o.customer = m.Customer; o.reason = lastSystem[String(m.ChatID)] || ''; return o;
  }) };
}

// ------------------------------------------------------------------
//  Admin review in the chat: an admin can Confirm or Decline an upload that is Needs review.
//  Confirm saves the Delivery row(s) as read (skips the "needs review" reasons), with the admin's name noted.
//  A split payment (two transactions for one JO): the admin adds the second ref and amount (typed, or read from picture 2).
// ------------------------------------------------------------------
function piAdminReviewTarget_(p, sess) {
  if (!sess || sess.userType !== 'admin') return { error: 'Only an admin can review.' };
  var rows = piReadAll_(PI_TAB_MSGS, PI_MSG_HEADERS);
  var m = rows.rows.filter(function (r) { return String(r.MsgID) === String(p.uploadId) && r.Kind === 'upload'; })[0];
  if (!m) return { error: 'Upload not found.' };
  if (String(m.Status) !== 'NeedsReview') return { error: 'This upload is ' + m.Status + ', not waiting for review.' };
  return { rows: rows, m: m };
}

function piAdminReviewInfo_(p, sess) {
  var t = piAdminReviewTarget_(p, sess);
  if (t.error) return { result: 'error', error: t.error };
  var m = t.m, payments = [];
  try { payments = JSON.parse(m.Payments || '[]'); } catch (e) { /* ignore */ }
  var joTotal = 0;
  piParseJos_(m.JOs).concat(piParseJos_(m.ExtraJOs)).forEach(function (jo) { try { var b = piJoBasic_(jo); if (b) joTotal += b.amount || 0; } catch (e) { /* skip */ } });
  var ids = String(m.PictureIDs).split(',').filter(String);
  var out = { result: 'success', payments: payments, joTotal: joTotal, pictures: ids.length, paymentType: String((payments[0] && payments[0].paymentType) || m.PaymentType || '') };
  if (String(p.read2) === '1') {
    if (ids.length < 2) return { result: 'error', error: 'There is no second picture to read.' };
    var blob = DriveApp.getFileById(ids[1]).getBlob();
    var parsed = JSON.parse(analyzeGcashScreenshot(Utilities.base64Encode(blob.getBytes()), blob.getContentType(), out.paymentType === 'Other Online Banking').getContent());
    if (parsed.error) return { result: 'error', error: parsed.error };
    out.second = { ref: String(parsed.fullRefNo || parsed.shortRefNo || '').replace(/\s+/g, ''), amount: parseFloat(parsed.amount) || 0, date: parsed.transactionDate || '' };
  }
  return out;
}

function piAdminReview_(p, sess) {
  var lock = LockService.getScriptLock();
  lock.waitLock(30000);
  PI_LOCK_HELD = true;
  try {
    var t = piAdminReviewTarget_(p, sess);
    if (t.error) return { result: 'error', error: t.error };
    var m = t.m, rows = t.rows;
    var note = String(p.note || '').trim(), who = sess.name + ' (admin)', now = piNowIso_();
    if (String(p.decision) === 'decline') {
      piFinish_(rows.sheet, m, 'Rejected', 'Declined by ' + who + (note ? ': ' + note : '.') + '\nNothing was saved. Please send it again if needed.', { ReviewNote: note, ConfirmedBy: who, ConfirmedAt: now });
      return { result: 'success', status: 'Rejected' };
    }
    var payments = JSON.parse(m.Payments || '[]');
    if (!payments.length || payments[0].noPay) return { result: 'error', error: 'This upload has no payment to confirm.' };
    var ref2 = String(p.ref2 || '').replace(/\s+/g, ''), amt2 = parseFloat(p.amount2) || 0;
    if (ref2 || amt2) {
      if (!ref2 || !(amt2 > 0)) return { result: 'error', error: 'For a second payment type both its ref # and its amount.' };
      var otherBank = payments[0].paymentType === 'Other Online Banking';
      if (!(otherBank ? /^[\x21-\x7E]{6,50}$/.test(ref2) : /^\d{6,50}$/.test(ref2))) return { result: 'error', error: 'The second ref # is not valid (' + (otherBank ? 'letters, numbers or symbols, 6 to 50 characters' : 'numbers only, 6 to 50 digits') + ').' };
      if (payments.some(function (x) { return String(x.ref).toLowerCase() === ref2.toLowerCase(); })) return { result: 'error', error: 'The second ref # is the same as the first.' };
      var dup2 = piDupCheck_(ref2, piParseJos_(m.JOs));
      if (dup2) return { result: 'error', error: 'Ref ' + ref2 + ' is already used on JO ' + dup2.jor + '.' };
      payments.push({ ref: ref2, amount: amt2, paymentType: payments[0].paymentType, readType: '', transactionDate: String(p.date2 || ''), fileId: String(m.PictureIDs).split(',')[1] || '' });
      piUpdateCells_(rows.sheet, PI_MSG_HEADERS, m._row, { Payments: JSON.stringify(payments) });
      m.Payments = JSON.stringify(payments);
    }
    var res = piSave_(rows.sheet, m, who, true);
    if (!res.ok) return { result: 'error', error: res.text };
    piFinish_(rows.sheet, m, 'Saved', 'Confirmed by ' + who + (note ? ' (' + note + ')' : '') + '.\n' + res.text, { ReviewNote: note, ConfirmedBy: who, ConfirmedAt: now, DeliveryUID: res.uid });
    return { result: 'success', status: 'Saved' };
  } finally {
    PI_LOCK_HELD = false;
    lock.releaseLock();
  }
}

function piAdminDecision_(p) {
  if (!piAdminOk_(p)) return { result: 'error', error: 'Not allowed.' };
  var lock = LockService.getScriptLock();
  lock.waitLock(30000);
  PI_LOCK_HELD = true;
  try {
    var rows = piReadAll_(PI_TAB_MSGS, PI_MSG_HEADERS);
    var m = rows.rows.filter(function (r) { return String(r.MsgID) === String(p.uploadId); })[0];
    if (!m || m.Kind !== 'upload') return { result: 'error', error: 'Upload not found.' };
    var note = String(p.note || '').trim();
    var who = String(p.reviewer || 'Admin');
    var now = piNowIso_();
    if (p.decision === 'reject') {
      piFinish_(rows.sheet, m, 'Rejected', 'The admin rejected this upload' + (note ? ': ' + note : '.') + '\nPlease send it again if needed.', { ReviewNote: note, ConfirmedBy: who, ConfirmedAt: now });
      return { result: 'success', status: 'Rejected' };
    }
    // approve: optional corrections to the first payment
    var payments = JSON.parse(m.Payments || '[]');
    if (payments.length && (p.ref || p.amount)) {
      if (p.ref) payments[0].ref = String(p.ref).replace(/\s+/g, '');
      if (p.amount) payments[0].amount = parseFloat(p.amount) || payments[0].amount;
      piUpdateCells_(rows.sheet, PI_MSG_HEADERS, m._row, { Payments: JSON.stringify(payments) });
      m.Payments = JSON.stringify(payments);
    }
    var res = piSave_(rows.sheet, m, who, true);
    if (!res.ok) return { result: 'error', error: res.text };
    piFinish_(rows.sheet, m, 'Saved', 'Approved by ' + who + (note ? ' (' + note + ')' : '') + '.\n' + res.text, { ReviewNote: note, ConfirmedBy: who, ConfirmedAt: now, DeliveryUID: res.uid });
    return { result: 'success', status: 'Saved' };
  } finally {
    PI_LOCK_HELD = false;
    lock.releaseLock();
  }
}


// ------------------------------------------------------------------
//  Unconfirmed uploads + daily email to the admin
// ------------------------------------------------------------------
/** Flags a ready-to-confirm upload that has waited 3 hours, and everything still waiting after 8 PM (Manila). */
function piFlagUnconfirmed_() {
  var rows = piReadAll_(PI_TAB_MSGS, PI_MSG_HEADERS);
  var nowMs = new Date().getTime();
  var hour = parseInt(Utilities.formatDate(new Date(), 'Asia/Manila', 'H'), 10);
  var today = Utilities.formatDate(new Date(), 'Asia/Manila', 'yyyy-MM-dd');
  rows.rows.forEach(function (m) {
    if (m.Kind !== 'upload' || m.Status !== 'ReadyToConfirm') return;
    var flags = [];
    try { flags = m.Flags ? JSON.parse(m.Flags) : []; } catch (e) { flags = []; }
    if (flags.some(function (f) { return f.type === 'NotConfirmed'; })) return;
    var t = m.Time instanceof Date ? m.Time : new Date(m.Time);
    var ageH = (nowMs - t.getTime()) / 3600000;
    var sameDay = Utilities.formatDate(t, 'Asia/Manila', 'yyyy-MM-dd') === today;
    var late = (hour >= 20 && sameDay) || (!sameDay);          // 8 PM sweep (and anything left from earlier days)
    if (ageH >= 3 || late) {
      flags.push({ type: 'NotConfirmed', text: 'NOT_CONFIRMED: waiting ' + Math.round(ageH * 10) / 10 + ' hours for ' + m.Sender });
      piUpdateCells_(rows.sheet, PI_MSG_HEADERS, m._row, { Flags: JSON.stringify(flags) });
      piAppendMsg_({ MsgID: piNewId_('S'), ChatID: m.ChatID, Time: piNowIso_(), Sender: 'System', Kind: 'system',
        Text: '\u26a0 This upload has not been confirmed yet. It has been flagged for review. Please press Confirm or Not right.', JOs: m.JOs, Status: 'NotConfirmed' });
    }
  });
}

/** Daily email (9 PM Manila) listing what needs the admin. Sent only when there is something to list. */
function inboxDailyEmail() {
  piFlagUnconfirmed_();
  var rows = piReadAll_(PI_TAB_MSGS, PI_MSG_HEADERS).rows.filter(function (m) { return m.Kind === 'upload'; });
  var items = rows.filter(function (m) {
    if (m.Status === 'NeedsReview' || m.Status === 'Failed') return true;
    if (m.Status === 'ReadyToConfirm') { try { return JSON.parse(m.Flags || '[]').some(function (f) { return f.type === 'NotConfirmed'; }); } catch (e) { return false; } }
    return false;
  });
  var sbw = piSbWaitingInfo_();
  var sbLines = [];
  if (sbw.oldestMin > 30) sbLines.push('- ' + Object.keys(sbw.waiting).length + ' save(s) have waited ' + sbw.oldestMin + ' minutes to be copied into the Delivery tab (timer piSbCopyToSheet may have stopped).');
  if (sbw.failed.length) sbLines.push('- ' + sbw.failed.length + ' save(s) FAILED to copy into the Delivery tab (Supabase table delivery_chat_saves, status failed).');
  if (!items.length && !sbLines.length) return;
  var to = PropertiesService.getScriptProperties().getProperty('APPROVAL_EMAIL_ADDRESS');
  if (!to) { Logger.log('inboxDailyEmail: Script Property APPROVAL_EMAIL_ADDRESS is not set.'); return; }
  var lines = items.map(function (m) {
    var label = m.Status === 'ReadyToConfirm' ? 'NOT CONFIRMED' : (m.Status === 'NeedsReview' ? 'NEEDS REVIEW' : 'FAILED');
    return '- ' + label + ' \u00b7 JO ' + m.JOs + ' \u00b7 ' + m.Sender + ' \u00b7 ' + piIso_(m.Time);
  });
  lines = lines.concat(sbLines);
  MailApp.sendEmail(to, 'Payment Inbox: ' + (items.length + sbLines.length) + ' item(s) need you', lines.join('\n') + '\n\nOpen the Payment Inbox review list in the Payments Portal to decide.');
}

// ------------------------------------------------------------------
//  ONE-TIME CLEANUP (run from the editor): old "Needs review" uploads re-checked under the new rules.
//    - only reason = payment date before the JO was created  -> "Please confirm" (ReadyToConfirm), warning only
//    - a reason = ref already used on another JO              -> Rejected
//    - anything else                                          -> left alone
//  Touches only the Status of the upload (and its chat) plus one system note in the chat. Nothing in the Delivery tab.
//  Writes every row it looked at to the tab "InboxCleanupLog".
//  inboxCleanupPreview() lists without changing anything; inboxCleanupOldReviews() applies it.
// ------------------------------------------------------------------
function inboxCleanupPreview() { return piCleanup_(false); }
function inboxCleanupOldReviews() { return piCleanup_(true); }

/**
 * Uploads tagged Rejected with "Ref X was just used on JO Y" where Y is the upload's OWN JO and JO Y's Delivery row really holds ref X:
 * the payment was saved by an earlier Confirm, so the tag becomes Saved. Other Rejected uploads are left alone.
 * Runs by itself with the 15-minute safety trigger. Run inboxFixSameJoRejected() from the editor to do it now; it lists every Rejected
 * "was just used / already used" upload (changed or genuine) in the tab InboxFixLog.
 */
function inboxFixSameJoRejected() { return piFixSameJoRejected_(true, true); }

/** Uploads that the scan above changed to Saved before it recorded who confirmed them: fill in the uploader as confirmer. */
function piBackfillConfirmer_() {
  var msgs = piReadAll_(PI_TAB_MSGS, PI_MSG_HEADERS), tagged = {}, n = 0;
  msgs.rows.forEach(function (m) {
    if (m.Kind === 'system' && /Tag corrected to Saved\./.test(String(m.Text))) tagged[String(m.ChatID)] = true;
  });
  msgs.rows.forEach(function (m) {
    if (m.Kind !== 'upload' || m.Status !== 'Saved' || String(m.ConfirmedBy || '').trim() || !tagged[String(m.ChatID)] || !m.Sender) return;
    piRetry_(function () { piUpdateCells_(msgs.sheet, PI_MSG_HEADERS, m._row, { ConfirmedBy: String(m.Sender), ConfirmedAt: m.Time }); }, 'backfill confirmer');
    n++;
  });
  if (n) Logger.log('Confirmer filled in for ' + n + ' uploads.');
  return n;
}
function inboxBackfillConfirmer() { return piBackfillConfirmer_(); }

/** Runs fn and tries again (with a pause) when Google reports a timeout / "service error" on a sheet call. */
function piRetry_(fn, label) {
  var last = null;
  for (var a = 1; a <= 5; a++) {
    try { return fn(); } catch (e) {
      last = e;
      if (!/timed out|Service|try again|Internal error|temporar/i.test(String(e))) throw e;
      Logger.log((label || 'call') + ' failed (try ' + a + '/5): ' + e);
      Utilities.sleep(1500 * a);
    }
  }
  throw last;
}

function piFixSameJoRejected_(apply, writeLog) {
  var msgs = piRetry_(function () { return piReadAll_(PI_TAB_MSGS, PI_MSG_HEADERS); }, 'read uploads');
  var cand = msgs.rows.filter(function (m) { return m.Kind === 'upload' && m.Status === 'Rejected'; });
  if (!cand.length) return 0;
  var lastText = {};       // ChatID -> latest "Ref X ... used on JO Y" system text
  msgs.rows.forEach(function (m) {
    if (m.Kind === 'system' && /Ref\s+(#\s*)?\S+\s+(was just|already) used on JO\s+\S+/i.test(String(m.Text))) lastText[String(m.ChatID)] = String(m.Text);
  });
  var refMap = null, chats = null, changed = 0, now = piNowIso_();
  var log = [['When', 'Uploaded', 'JO', 'Uploaded by', 'Ref', 'Used on JO', 'Result']];
  cand.forEach(function (m) {
    var text = lastText[String(m.ChatID)];
    if (!text) return;
    var mm = text.match(/Ref\s+(?:#\s*)?(\S+)\s+(?:was just|already) used on JO\s+([A-Za-z0-9_-]+)/i);
    if (!mm) return;
    var ref = mm[1], usedOn = mm[2].replace(/^#/, '').trim();
    var own = piParseJos_(m.JOs).map(function (j) { return String(j).replace(/^#/, '').trim().toLowerCase(); });
    var result = 'genuine duplicate (ref is on another JO)';
    if (own.indexOf(usedOn.toLowerCase()) > -1) {
      refMap = refMap || piRetry_(function () { return piDeliveryRefMap_(); }, 'read delivery refs');
      var saved = String(refMap[usedOn] || '').trim().toLowerCase() === ref.toLowerCase();
      result = saved ? 'saved on its own JO: tag changed to Saved' : 'same JO, but its Delivery row does not hold this ref: left Rejected';
      if (saved && apply) {
        var note = 'Ref ' + ref + ' is saved on JO ' + usedOn + ' in the Delivery tab (an earlier Confirm already wrote it). Tag corrected to Saved.';
        piRetry_(function () {
          chats = chats || piReadAll_(PI_TAB_CHATS, PI_CHAT_HEADERS);
          // the uploader pressed the Confirm that wrote the Delivery row (only the owner can confirm), so the "by ..." label shows them
          piUpdateCells_(msgs.sheet, PI_MSG_HEADERS, m._row, { Status: 'Saved', ConfirmedBy: String(m.ConfirmedBy || m.Sender || ''), ConfirmedAt: m.ConfirmedAt || m.Time });       // the status goes first: a re-run skips this upload from then on
          var c = chats.rows.filter(function (x) { return String(x.ChatID) === String(m.ChatID); })[0];
          if (c) piUpdateCells_(chats.sheet, PI_CHAT_HEADERS, c._row, { Status: 'Saved', LastActivity: now, LastText: note });
          piAppendMsg_({ MsgID: piNewId_('S'), ChatID: m.ChatID, Time: now, Sender: 'System', Kind: 'system', Text: note, JOs: m.JOs, Status: 'Saved' });
        }, 'save upload');
        changed++;
      }
    }
    log.push([now, m.Time instanceof Date ? Utilities.formatDate(m.Time, 'Asia/Manila', 'MM/dd/yyyy HH:mm') : String(m.Time), String(m.JOs), String(m.Sender), ref, usedOn, result]);
  });
  if (writeLog) {
    // the log is written last and in one go (a timeout here does not undo the fixes above); a failure only means the log tab is missing
    try {
      piRetry_(function () {
        var ss = piSs_();
        var sh = ss.getSheetByName('InboxFixLog') || ss.insertSheet('InboxFixLog');
        sh.clearContents(); sh.getRange(1, 1, log.length, log[0].length).setValues(log);
      }, 'write InboxFixLog');
    } catch (e) { Logger.log('Could not write InboxFixLog: ' + e + '\n' + log.map(function (r2) { return r2.join(' · '); }).join('\n')); }
    Logger.log('Rejected duplicate-ref uploads looked at: ' + (log.length - 1) + ', changed to Saved: ' + changed + '. See tab InboxFixLog.');
  }
  return changed;
}

function piCleanup_(apply) {
  var msgs = piReadAll_(PI_TAB_MSGS, PI_MSG_HEADERS);
  var chats = piReadAll_(PI_TAB_CHATS, PI_CHAT_HEADERS);
  var lastReview = {};      // ChatID -> text of the latest "Needs review first" system note
  msgs.rows.forEach(function (m) {
    if (m.Kind === 'system' && /(Sir Will needs to look at this first|Needs review first)/.test(String(m.Text))) lastReview[String(m.ChatID)] = String(m.Text);
  });
  var log = [['When', 'JO', 'Uploaded by', 'Old status', 'Reasons found', 'Action', 'Applied']];
  var now = piNowIso_();
  msgs.rows.forEach(function (m) {
    if (m.Kind !== 'upload' || m.Status !== 'NeedsReview') return;
    var text = lastReview[String(m.ChatID)] || '';
    var reasons = /(Sir Will needs to look at this first|Needs review first):/.test(text) ? text.split(/(?:Sir Will needs to look at this first|Needs review first):/)[1].split('\n- ').map(function (x) { return x.replace(/^\s*-\s*/, '').trim(); }).filter(String) : [];
    var action = 'left alone';
    var dup = reasons.some(function (r) { return /already used on JO/i.test(r); });
    var dateOnly = reasons.length > 0 && reasons.every(function (r) { return /earlier than the JO was created/i.test(r); });
    if (dup) action = 'Rejected';
    else if (dateOnly) action = 'ReadyToConfirm';
    if (apply && action !== 'left alone') {
      var note = action === 'Rejected'
        ? 'Re-checked under the new rules: this ref was already used on another JO, so the upload is Rejected. Nothing was saved.'
        : 'Re-checked under the new rules: the payment date earlier than the JO is now only a warning. Please press Confirm or Not right.';
      piUpdateCells_(msgs.sheet, PI_MSG_HEADERS, m._row, { Status: action });
      var c = chats.rows.filter(function (x) { return String(x.ChatID) === String(m.ChatID); })[0];
      if (c) piUpdateCells_(chats.sheet, PI_CHAT_HEADERS, c._row, { Status: action, LastActivity: now, LastText: note });
      piAppendMsg_({ MsgID: piNewId_('S'), ChatID: m.ChatID, Time: now, Sender: 'System', Kind: 'system', Text: note, JOs: m.JOs, Status: action });
    }
    log.push([now, String(m.JOs), String(m.Sender), 'NeedsReview', reasons.join(' | ') || '(no reason text found)', action, apply && action !== 'left alone' ? 'yes' : 'no']);
  });
  var ss = piSs_();
  var sh = ss.getSheetByName('InboxCleanupLog') || ss.insertSheet('InboxCleanupLog');
  sh.clear(); sh.getRange(1, 1, log.length, log[0].length).setValues(log);
  Logger.log((apply ? 'APPLIED' : 'PREVIEW') + ': ' + (log.length - 1) + ' Needs review rows looked at. See tab InboxCleanupLog.\n' + log.slice(1).map(function (r) { return r.join(' · '); }).join('\n'));
  return log.length - 1;
}

// ------------------------------------------------------------------
//  Raw data check of upload refs (READ ONLY): LavarPOSRaw tabs Gcash and Other Online Banking.
//  Codes: OK (full ref found, amount fits) | OK6 (found by the last 6 characters) | AMT (ref found, amount differs
//  by more than 20) | TYPO (one character off a real ref) | WAIT (not found, but the upload is newer than the latest
//  raw-data date, so the report is probably not loaded yet) | NF (not found) | NA (cash, unpaid or no ref).
//  inboxRefVerify (admin) feeds the "Raw data verified" column of the Master view.
//  inboxRefCheck() in the editor writes the same result to the tab InboxRefCheck.
// ------------------------------------------------------------------
function piRefKey_(v) {
  var s = String(v == null ? '' : v).trim().toUpperCase();
  if (!s) return '';
  if (/^\d+$/.test(s)) return s.replace(/^0+/, '') || '0';
  return s.replace(/\s+/g, '');
}
function piRefAlnum_(v) { return String(v == null ? '' : v).toUpperCase().replace(/[^A-Z0-9]/g, ''); }
function piOneOff_(a, b) {
  if (a === b) return false;
  var la = a.length, lb = b.length, i;
  if (Math.abs(la - lb) > 1) return false;
  if (la === lb) {
    var d = [];
    for (i = 0; i < la; i++) if (a.charAt(i) !== b.charAt(i)) { d.push(i); if (d.length > 2) return false; }
    if (d.length === 1) return true;
    return d.length === 2 && d[1] === d[0] + 1 && a.charAt(d[0]) === b.charAt(d[1]) && a.charAt(d[1]) === b.charAt(d[0]);
  }
  var s = la < lb ? a : b, l = la < lb ? b : a;
  for (var j = 0; j < l.length; j++) if (l.slice(0, j) + l.slice(j + 1) === s) return true;
  return false;
}
function piToDay_(v) {
  var d = v instanceof Date ? v : new Date(String(v));
  return isNaN(d.getTime()) ? null : new Date(d.getFullYear(), d.getMonth(), d.getDate());
}
// The calendar day of a raw-data date cell, read in the raw sheet's own time zone (a date-only cell is midnight there).
function piDayInTz_(v, tzS) {
  if (v instanceof Date && !isNaN(v.getTime())) {
    var p = Utilities.formatDate(v, tzS, 'yyyy-MM-dd').split('-');
    return new Date(Number(p[0]), Number(p[1]) - 1, Number(p[2]));
  }
  return piToDay_(v);
}
function piRealTime_(ymd, hm) {
  if (hm === '00:00') return false;
  if (ymd < '2026-10-25' && (hm === '15:00' || hm === '16:00')) return false;
  return true;
}
function piRefIndex_(tailRows) {
  var raw = SpreadsheetApp.openById(PI_POS_RAW_ID), tzS = raw.getSpreadsheetTimeZone();
  var src = [
    { tab: 'Gcash', ref: 7, amt: 8, date: 1, name: 10, six: 11, label: 'GCash' },
    { tab: 'Other Online Banking', ref: 2, amt: 3, date: 1, name: 4, six: 0, label: 'Bank' }
  ];
  var idx = { full: {}, alnum: {}, six: {}, all: [], newest: null, newestBy: {} };
  var tz = Session.getScriptTimeZone();
  src.forEach(function (s) {
    var sh = raw.getSheetByName(s.tab);
    if (!sh || sh.getLastRow() < 2) return;
    var w = Math.max(s.ref, s.amt, s.date, s.name, s.six);
    var first = 2, cnt = sh.getLastRow() - 1;
    if (tailRows && cnt > tailRows) { first = sh.getLastRow() - tailRows + 1; cnt = tailRows; }      // newest rows only (the tabs grow downward)
    var vals = piRetry_(function () { return sh.getRange(first, 1, cnt, w).getValues(); }, 'read ' + s.tab);
    vals.forEach(function (r) {
      var day = piDayInTz_(r[s.date - 1], tzS);
      if (day && (!idx.newest || day > idx.newest)) idx.newest = day;
      if (day && (!idx.newestBy[s.label] || day > idx.newestBy[s.label])) idx.newestBy[s.label] = day;
      var k = piRefKey_(r[s.ref - 1]);
      if (!k) return;
      var rawDate = r[s.date - 1];
      var o = { k: k, a: piRefAlnum_(r[s.ref - 1]), raw: String(r[s.ref - 1]), amt: Number(String(r[s.amt - 1]).replace(/,/g, '')),
        d: day ? Utilities.formatDate(day, tz, 'MM/dd/yyyy') : '', iso: day ? Utilities.formatDate(day, tz, 'yyyy-MM-dd') : '',
        // Rows before 2026-10-25 carry a fake time from the old import (midnight in a US Pacific zone: 15:00 in US summer time, 16:00 in winter time).
        // From 2026-10-25 on the import keeps the PDF's real date and time, so only 00:00 (no time) is hidden there.
        t: rawDate instanceof Date && piRealTime_(Utilities.formatDate(rawDate, tzS, 'yyyy-MM-dd'), Utilities.formatDate(rawDate, tzS, 'HH:mm')) ? Utilities.formatDate(rawDate, tzS, 'HH:mm') : '',
        name: String(r[s.name - 1] || ''), src: s.label };
      var six = s.six ? piRefKey_(r[s.six - 1]) : '';
      if (!idx.full[k]) idx.full[k] = [];
      idx.full[k].push(o);
      if (o.a && !idx.alnum[o.a]) idx.alnum[o.a] = o;
      var tail = /^\d+$/.test(o.a) ? o.a.slice(-6).replace(/^0+/, '') : '';
      o.six = six || tail;
      [six, tail].forEach(function (t) { if (t) { if (!idx.six[t]) idx.six[t] = []; if (idx.six[t].indexOf(o) < 0) idx.six[t].push(o); } });
      idx.all.push(o);
    });
  });
  return idx;
}
/** The raw index for the shop app call, kept in the cache (the raw tabs are slow to open: 13 s). Rebuilt from cache in a few ms. */
var PI_IDX_BUILT = false;     // true when the last piRefIndexCached_ call had to read the raw tabs
function piRefIndexCached_(fresh) {
  PI_IDX_BUILT = false;
  var cache = CacheService.getScriptCache(), KEY = 'pi_ridx1_';
  var all = null, newest = null, newestBy = {};
  if (!fresh) {
    var head = cache.get(KEY + 'n');
    if (head) {
      var n = parseInt(head, 10), keys = [];
      for (var i = 0; i < n; i++) keys.push(KEY + i);
      var got = cache.getAll(keys), txt = '';
      for (var j = 0; j < n; j++) { if (!got[KEY + j]) { txt = ''; break; } txt += got[KEY + j]; }
      if (txt) { try { var d = JSON.parse(txt); all = d.all; newest = d.newest ? new Date(d.newest) : null; Object.keys(d.nb || {}).forEach(function (k) { newestBy[k] = new Date(d.nb[k]); }); } catch (e) { all = null; } }
    }
  }
  if (!all) {
    var built = piRefIndex_(PI_APP_TAIL_ROWS);
    PI_IDX_BUILT = true;
    all = built.all; newest = built.newest; newestBy = built.newestBy;
    var nbm = {}; Object.keys(newestBy).forEach(function (k) { nbm[k] = newestBy[k].getTime(); });
    var txt2 = JSON.stringify({ all: all, newest: newest ? newest.getTime() : 0, nb: nbm });
    var puts = {}, cnt = 0;
    for (var p = 0; p < txt2.length; p += 90000) { puts[KEY + cnt] = txt2.slice(p, p + 90000); cnt++; }
    puts[KEY + 'n'] = String(cnt);
    try { cache.putAll(puts, 3600); } catch (e2) { Logger.log('raw index cache: ' + e2); }
    return built;
  }
  var idx = { full: {}, alnum: {}, six: {}, all: all, newest: newest, newestBy: newestBy };
  all.forEach(function (o) {
    if (!idx.full[o.k]) idx.full[o.k] = [];
    idx.full[o.k].push(o);
    if (o.a && !idx.alnum[o.a]) idx.alnum[o.a] = o;
    var tail = /^\d+$/.test(o.a) ? o.a.slice(-6).replace(/^0+/, '') : '';
    [o.six, tail].forEach(function (t) { if (t) { if (!idx.six[t]) idx.six[t] = []; if (idx.six[t].indexOf(o) < 0) idx.six[t].push(o); } });
  });
  return idx;
}
function piPickByAmt_(list, amt) {
  if (!list || !list.length) return null;
  if (amt !== null) for (var i = 0; i < list.length; i++) if (Math.abs(list[i].amt - amt) <= 20) return list[i];
  return list[0];
}
// One payment of one upload -> { s: code, f: found ref, src, a: found amount, d: found date, n: found name }
function piRefVerifyOne_(idx, ref, amt, type, uploadDay) {
  if (type === 'Cash' || type === 'Unpaid') return { s: 'NA' };
  var k = piRefKey_(ref);
  if (!k || /^NOREF/i.test(String(ref))) return { s: 'NA' };
  var al = piRefAlnum_(ref), hit = piPickByAmt_(idx.full[k], amt), code = 'OK';
  if (!hit && idx.alnum[al]) hit = idx.alnum[al];
  if (!hit && /^\d{6}$/.test(String(ref).trim())) { hit = piPickByAmt_(idx.six[k], amt); code = 'OK6'; }
  if (!hit && al.length >= 8) {            // bank refs: the raw text may carry or lack a prefix
    for (var i = 0; i < idx.all.length && !hit; i++) {
      var b = idx.all[i].a;
      if (b.length >= 8 && (b.indexOf(al) > -1 || al.indexOf(b) > -1)) { hit = idx.all[i]; code = 'OK'; }
    }
  }
  if (hit) {
    if (amt !== null && Math.abs(hit.amt - amt) > 20) code = 'AMT';
    return { s: code, f: hit.raw, src: hit.src, a: hit.amt, d: hit.d, n: hit.name };
  }
  if (k.length >= 8) {
    for (var j = 0; j < idx.all.length; j++) {
      if (piOneOff_(k, idx.all[j].k)) return { s: 'TYPO', f: idx.all[j].raw, src: idx.all[j].src, a: idx.all[j].amt, d: idx.all[j].d, n: idx.all[j].name };
    }
  }
  if (idx.newest && uploadDay && uploadDay > idx.newest) return { s: 'WAIT' };
  return { s: 'NF' };
}
var PI_REF_SEVERITY = { NA: 0, OK: 1, OK6: 2, WAIT: 3, TYPO: 4, AMT: 5, NF: 6 };
function piRefVerifyAll_(onRow, onlyWho, idxOpt, idsOnly) {
  var idx = idxOpt || piRefIndex_();
  var tz = Session.getScriptTimeZone(), out = {}, upFull = {}, upSix = {}, upAl = {}, firstDay = '', upList = [];
  piReadAll_(PI_TAB_MSGS, PI_MSG_HEADERS).rows.forEach(function (m) {
    if (m.Kind !== 'upload' || m.Status === 'Deleted') return;
    if (onlyWho && String(m.Sender || '') !== onlyWho) return;
    if (idsOnly && !idsOnly[String(m.MsgID)]) return;
    var pays = []; try { pays = m.Payments ? JSON.parse(m.Payments) : []; } catch (e) { pays = []; }
    if (!pays.length) pays = [{}];
    var tm = new Date(piIso_(m.Time)), day = isNaN(tm.getTime()) ? null : new Date(tm.getFullYear(), tm.getMonth(), tm.getDate());
    var worst = null;
    if (day) { var dIso = Utilities.formatDate(day, tz, 'yyyy-MM-dd'); if (!firstDay || dIso < firstDay) firstDay = dIso; }
    pays.forEach(function (p) {
      var ref = String(p.ref || ''), amt = p.amount === undefined || p.amount === '' ? null : Number(p.amount);
      var kk = piRefKey_(ref);
      if (kk && !/^NOREF/i.test(ref)) { upFull[kk] = 1; upAl[piRefAlnum_(ref)] = 1; if (/^\d{6}$/.test(ref.trim())) upSix[kk] = 1; }
      var r = piRefVerifyOne_(idx, ref, amt, String(m.PaymentType || p.paymentType || ''), day);
      if (kk) upList.push({ msg: m.MsgID, jos: String(m.JOs), ref: ref, k: kk, amt: amt, iso: day ? Utilities.formatDate(day, tz, 'yyyy-MM-dd') : '', r: r });
      if (onRow) onRow(m, ref, amt, r);
      if (!worst || PI_REF_SEVERITY[r.s] > PI_REF_SEVERITY[worst.s]) worst = r;   // an upload with several payments shows its worst one
    });
    out[m.MsgID] = worst;
  });
  if (idsOnly) return { map: out, newest: {}, missing: [] };
  var nb = {};
  Object.keys(idx.newestBy).forEach(function (k) { nb[k] = Utilities.formatDate(idx.newestBy[k], tz, 'MM/dd'); });
  // GCash report lines (last 45 days, from the first upload day on) that no upload in the chat carries
  var missing = [], from = new Date(Date.now() - 45 * 86400000), fromIso = Utilities.formatDate(from, tz, 'yyyy-MM-dd');
  var delMap = null;
  idx.all.forEach(function (o) {
    if (!o.iso || o.iso < fromIso || o.iso < firstDay) return;
    if (upFull[o.k] || upAl[o.a] || (o.six && upSix[o.six])) return;
    if (o.src === 'Bank' && o.a.length >= 8 && Object.keys(upAl).some(function (u) { return u.length >= 8 && (u.indexOf(o.a) > -1 || o.a.indexOf(u) > -1); })) return;   // bank refs may be saved with or without a prefix
    if (delMap === null) delMap = piDeliveryRefToJo_();
    missing.push({ day: o.iso, src: o.src, t: o.t, ref: o.raw, amt: o.amt, name: o.name, note: piMissingNote_(o, upList, delMap, out) });
  });
  return { map: out, newest: nb, missing: missing };
}
// ref -> JO for every Delivery-tab row that holds a ref (written by the chat or by the older tool)
function piDeliveryRefToJo_() {
  if (dmOn_()) return dmRefToJo_();
  var map = {};
  try {
    var id = PropertiesService.getScriptProperties().getProperty('key');
    var hdr = (Sheets.Spreadsheets.Values.get(id, PI_TAB_DELIVERY + '!1:1').values || [[]])[0].map(piNorm_);
    var j = hdr.indexOf('jor'), g = hdr.indexOf('gcashinfo');
    if (j < 0 || g < 0) return map;
    var from = Math.min(j, g), to = Math.max(j, g);
    (Sheets.Spreadsheets.Values.get(id, PI_TAB_DELIVERY + '!' + piColLetter_(from + 1) + '2:' + piColLetter_(to + 1)).values || []).forEach(function (r) {
      var jo = String(r[j - from] == null ? '' : r[j - from]).trim(), ref = String(r[g - from] == null ? '' : r[g - from]).trim();
      if (jo && ref && !/^NOREF/i.test(ref)) { var k = piRefKey_(ref); if (!map[k]) map[k] = jo; }
    });
  } catch (e) { Logger.log('piDeliveryRefToJo_ ' + e); }
  return map;
}
// A short comment for one GCash report line that no chat upload carries
function piMissingNote_(o, upList, delMap, verMap) {
  var jo = delMap[o.k];
  if (!jo && /^\d+$/.test(o.a)) { var tail = o.a.slice(-6); for (var dk in delMap) { if (/^\d+$/.test(dk) && dk.length > 6 && dk.slice(-6) === tail && dk.length === o.k.length) { jo = delMap[dk]; break; } } }
  if (jo) return 'In the Delivery tab as JO ' + jo + ' (not from the chat)';
  var i, u;
  if (o.k.length >= 8) for (i = 0; i < upList.length; i++) { u = upList[i]; if (piOneOff_(o.k, u.k)) return 'Maybe JO ' + u.jos + ': upload ref ' + u.ref + ' is one character off (' + (u.iso || '?') + ')'; }
  for (i = 0; i < upList.length; i++) {
    u = upList[i];
    if (u.amt !== null && Math.abs(u.amt - o.amt) < 0.01 && (u.r.s === 'NF' || u.r.s === 'TYPO') && u.iso && o.iso && Math.abs((new Date(u.iso) - new Date(o.iso)) / 86400000) <= 2) return 'Maybe JO ' + u.jos + ': same amount, but its ref ' + u.ref + ' is not in the report';
  }
  return 'Not uploaded on any day';
}
var PI_VERIFY_TTL = 1200;       // seconds the Master view's raw data check stays cached

function piBigCachePut_(key, obj, ttl) {
  var txt = JSON.stringify(obj), puts = {}, cnt = 0;
  for (var i = 0; i < txt.length; i += 90000) { puts[key + cnt] = txt.slice(i, i + 90000); cnt++; }
  puts[key + 'n'] = String(cnt);
  try { CacheService.getScriptCache().putAll(puts, ttl); } catch (e) { Logger.log('big cache ' + key + ': ' + e); }
}
function piBigCacheGet_(key) {
  var cache = CacheService.getScriptCache(), head = cache.get(key + 'n');
  if (!head) return null;
  var n = parseInt(head, 10), keys = [];
  for (var i = 0; i < n; i++) keys.push(key + i);
  var got = cache.getAll(keys), txt = '';
  for (var j = 0; j < n; j++) { if (!got[key + j]) return null; txt += got[key + j]; }
  try { return JSON.parse(txt); } catch (e) { return null; }
}
/** Whole check for a scope ('' = admin: every upload), stored in the cache. The 15-minute safety run refreshes the admin one. */
function piRefVerifyStore_(who) {
  var r = piRefVerifyAll_(null, who);
  var v = { map: r.map, newest: r.newest, missing: r.missing, at: Date.now() };
  piBigCachePut_('pi_vf1_' + (who || '*') + '_', v, PI_VERIFY_TTL);
  return v;
}

function piRefVerify_(p, sess) {
  // admin: every upload; staff: only their own uploads (same rule as the rest of the page)
  var who = sess.userType === 'admin' ? '' : sess.name;
  var v = String(p.fresh) === '1' ? null : piBigCacheGet_('pi_vf1_' + (who || '*') + '_');
  if (!v) v = piRefVerifyStore_(who);
  else {
    // uploads that arrived after the cached check are verified now against the recent raw rows (fast), and added
    var fresh = [];
    piReadAll_(PI_TAB_MSGS, PI_MSG_HEADERS).rows.forEach(function (m) {
      if (m.Kind === 'upload' && m.Status !== 'Deleted' && (!who || String(m.Sender || '') === who) && !v.map[m.MsgID]) fresh.push(String(m.MsgID));
    });
    if (fresh.length) {
      var set = {}; fresh.forEach(function (id) { set[id] = true; });
      var add = piRefVerifyAll_(null, who, piRefIndexCached_(false), set);
      Object.keys(add.map).forEach(function (id) { v.map[id] = add.map[id]; });
    }
  }
  return { result: 'success', map: v.map, newest: v.newest, missing: sess.userType === 'admin' ? v.missing : [], cachedAt: v.at };
}

function inboxRefCheck() {
  var out = [['Checked', 'Upload time', 'JO#', 'Customer', 'Uploader', 'Status', 'Ref on upload', 'Amount on upload', 'Result', 'Found ref', 'Found in', 'Found amount', 'Found date', 'Found name']];
  var now = new Date(), tally = {};
  piRefVerifyAll_(function (m, ref, amt, r) {
    if (r.s === 'NA') return;
    tally[r.s] = (tally[r.s] || 0) + 1;
    out.push([now, piIso_(m.Time), String(m.JOs), String(m.Customer || ''), String(m.Sender || ''), String(m.Status || ''), ref, amt === null ? '' : amt, r.s,
      r.f || '', r.src || '', r.a === undefined ? '' : r.a, r.d || '', r.n || '']);
  });
  var ss = piSs_();
  var sh = ss.getSheetByName('InboxRefCheck') || ss.insertSheet('InboxRefCheck');
  sh.clear();
  sh.getRange(1, 1, out.length, out[0].length).setValues(out);
  sh.getRange(1, 1, 1, out[0].length).setFontWeight('bold');
  sh.setFrozenRows(1);
  Logger.log('InboxRefCheck written: ' + (out.length - 1) + ' rows ' + JSON.stringify(tally));
  return tally;
}


// ------------------------------------------------------------------
//  Shop app J.O. data (pushed by the app) and associations (read by the app)
//    appPushJos {key, jos:[{jo,customer,total,date,status,paidDate}], full:true|false}
//    appAssociationsSince {key, since?, pending?}  appAssociationsFor {key, jo}  appAssociationsAck {key, ids[]}
//  An association is recorded on the Saved upload itself (ExtraJOs), so nothing else is stored except the app's acknowledgements.
// ------------------------------------------------------------------
var PI_TAB_APPJOS = 'AppJos';
var PI_APPJOS_HEADERS = ['JO', 'Customer', 'Total', 'Date', 'Status', 'PaidDate', 'UpdatedAt'];
var PI_TAB_APPACK = 'AppAssocAck';
var PI_APPACK_HEADERS = ['AssocID', 'AckedAt'];
var PI_APPJOS_FRESH_MS = 24 * 3600 * 1000;      // the pushed list is used for the Associate window while it is at most a day old
var PI_JO_SOURCE = { src: 'pos', at: '' };      // where the last candidate list came from (shown in the window)

function piAppJosSheet_() {
  var sh = piSheet_(PI_TAB_APPJOS, PI_APPJOS_HEADERS);
  sh.getRange('A:A').setNumberFormat('@'); sh.getRange('D:D').setNumberFormat('@'); sh.getRange('F:F').setNumberFormat('@');
  return sh;
}

function piAppPushJos_(p) {
  if (!piAppKeyOk_(p)) return { ok: false, error: 'Not allowed.' };
  var list = p.jos;
  if (typeof list === 'string') { try { list = JSON.parse(list); } catch (e) { return { ok: false, error: 'jos is not valid JSON.' }; } }
  if (!Array.isArray(list)) return { ok: false, error: 'Missing jos list.' };
  var lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    var sh = piAppJosSheet_();
    var full = p.full === true || String(p.full) === 'true';
    var map = {}, order = [];
    if (!full && sh.getLastRow() >= 2) {
      sh.getRange(2, 1, sh.getLastRow() - 1, PI_APPJOS_HEADERS.length).getValues().forEach(function (r) {
        var jo = String(r[0]).trim(); if (!jo) return;
        map[jo] = r.map(function (v) { return v == null ? '' : v; }); order.push(jo);
      });
    }
    var now = piNowIso_(), n = 0, bad = 0;
    list.forEach(function (x) {
      var jo = String(x.jo == null ? (x.jor == null ? '' : x.jor) : x.jo).trim().replace(/^#/, '');
      if (!piIsJo_(jo)) { bad++; return; }
      var st = /^\[?\s*unpaid\s*\]?$/i.test(String(x.status || '')) || String(x.status || '').toUpperCase() === 'UNPAID' ? 'UNPAID' : 'PAID';
      if (!map[jo]) order.push(jo);
      map[jo] = [jo, String(x.customer || '').trim(), parseFloat(String(x.total == null ? x.totalAmount : x.total).replace(/[^0-9.\-]/g, '')) || 0,
        String(x.date || ''), st, String(x.paidDate || ''), now];
      n++;
    });
    var rows = order.map(function (jo) { return map[jo]; });
    if (sh.getLastRow() >= 2) sh.getRange(2, 1, sh.getLastRow() - 1, PI_APPJOS_HEADERS.length).clearContent();
    if (rows.length) {
      if (sh.getMaxRows() < rows.length + 1) sh.insertRowsAfter(sh.getMaxRows(), rows.length + 1 - sh.getMaxRows());
      sh.getRange(2, 1, rows.length, PI_APPJOS_HEADERS.length).setValues(rows);
    }
    var props = PropertiesService.getScriptProperties();
    props.setProperty('APPJOS_AT', now);
    if (full) props.setProperty('APPJOS_FULL_AT', now);
    return { ok: true, received: list.length, stored: n, rejected: bad, total: rows.length, full: full, at: now };
  } finally { lock.releaseLock(); }
}

/** Candidate rows (same shape as the POS ones) from the app's pushed J.O. list, or null when there is none or it is older than a day. */
function piAppJoRows_(matchFn, paidMonths, limit) {
  var at = PropertiesService.getScriptProperties().getProperty('APPJOS_AT');
  if (!at || Date.now() - new Date(at).getTime() > PI_APPJOS_FRESH_MS) return null;
  var sh = SpreadsheetApp.openById(PropertiesService.getScriptProperties().getProperty('key')).getSheetByName(PI_TAB_APPJOS);
  if (!sh || sh.getLastRow() < 2) return null;
  var cutoff = 0;
  if (paidMonths > 0) { var c = new Date(); c.setMonth(c.getMonth() - paidMonths); cutoff = c.getTime(); }
  var out = [];
  sh.getRange(2, 1, sh.getLastRow() - 1, PI_APPJOS_HEADERS.length).getValues().forEach(function (r) {
    var jo = String(r[0]).trim(); if (!jo) return;
    var unpaid = String(r[4]) === 'UNPAID';
    var paidTs = Date.parse(String(r[5])) || 0;
    if (!unpaid && !(cutoff && paidTs >= cutoff)) return;
    var ts = Date.parse(String(r[3])) || 0;
    var row = { jo: jo, customer: String(r[1] || '').trim(), total: Number(r[2]) || 0, date: String(r[3] || ''), ts: ts,
      status: unpaid ? 'UNPAID' : 'PAID', paidTs: paidTs, paidDate: paidTs ? Utilities.formatDate(new Date(paidTs), 'Asia/Manila', 'yyyy-MM-dd') : String(r[5] || ''), reported: '' };
    if (matchFn(row)) out.push(row);
  });
  out.sort(function (a, b) { return a.status !== b.status ? (a.status === 'UNPAID' ? -1 : 1) : (a.status === 'UNPAID' ? b.ts - a.ts : b.paidTs - a.paidTs); });
  PI_JO_SOURCE = { src: 'app', at: at };
  return limit ? out.slice(0, limit) : out;
}

/** Associations derived from the Saved uploads: [{id, uploadId, mainJo, jo, ref, amount, paymentType, confirmedBy, confirmedAt, otherJos}] */
function piAssocAll_() {
  var rows = piReadAll_(PI_TAB_MSGS, PI_MSG_HEADERS), out = [];
  rows.rows.forEach(function (m) {
    if (m.Kind !== 'upload' || String(m.Status) !== 'Saved' || !String(m.ExtraJOs || '').trim()) return;
    piHealExtraJos_(rows.sheet, m);
    var pay; try { pay = JSON.parse(m.Payments || '[]')[0]; } catch (e) { pay = null; }
    if (!pay || !pay.ref) return;
    var mainJos = piParseJos_(m.JOs), extras = piParseJos_(m.ExtraJOs).filter(function (x) { return piIsJo_(x) && mainJos.indexOf(x) < 0; });
    var at = m.ConfirmedAt instanceof Date ? piIso_(m.ConfirmedAt) : String(m.ConfirmedAt || '');
    extras.forEach(function (jo) {
      out.push({ id: String(m.MsgID) + ':' + jo, uploadId: String(m.MsgID), mainJo: mainJos[0] || '', jo: jo, ref: String(pay.ref), amount: Number(pay.amount) || 0,
        paymentType: String(m.PaymentType || pay.paymentType || ''), confirmedBy: String(m.ConfirmedBy || ''), confirmedAt: at, customer: String(m.Customer || ''),
        otherJos: extras.filter(function (x) { return x !== jo; }),
        adminConfirmed: !!String(m.AdminConfirmedAt || '').trim(), adminConfirmedBy: String(m.AdminConfirmedBy || ''), adminConfirmedAt: m.AdminConfirmedAt instanceof Date ? piIso_(m.AdminConfirmedAt) : String(m.AdminConfirmedAt || '') });
    });
  });
  return out;
}

/** Saved uploads for the shop app's "Needs admin confirm" list. {since?, onlyPending?} (default: last 14 days, all). */
function piAppPaymentsPending_(p) {
  if (!piAppKeyOk_(p)) return { ok: false, error: 'Not allowed.' };
  var since = String(p.since || ''), only = p.onlyPending === true || String(p.onlyPending) === 'true';
  var cutoff = since ? since : Utilities.formatDate(new Date(Date.now() - 14 * 86400000), 'Asia/Manila', "yyyy-MM-dd'T'00:00:00XXX");
  var rows = piReadAll_(PI_TAB_MSGS, PI_MSG_HEADERS), out = [];
  rows.rows.forEach(function (m) {
    if (m.Kind !== 'upload' || String(m.Status) !== 'Saved') return;
    var at = m.ConfirmedAt instanceof Date ? piIso_(m.ConfirmedAt) : String(m.ConfirmedAt || '');
    if (at < cutoff) return;
    var done = !!String(m.AdminConfirmedAt || '').trim();
    if (only && done) return;
    var pay; try { pay = JSON.parse(m.Payments || '[]')[0] || {}; } catch (e) { pay = {}; }
    var mainJos = piParseJos_(m.JOs);
    out.push({ uploadId: String(m.MsgID), mainJos: mainJos, extraJos: piParseJos_(m.ExtraJOs).filter(function (x) { return piIsJo_(x) && mainJos.indexOf(x) < 0; }),
      ref: String(pay.ref || ''), amount: Number(pay.amount) || 0, paymentType: String(m.PaymentType || pay.paymentType || ''), customer: String(m.Customer || ''),
      staff: String(m.Sender || ''), confirmedBy: String(m.ConfirmedBy || ''), confirmedAt: at,
      adminConfirmed: done, adminConfirmedBy: String(m.AdminConfirmedBy || ''), adminConfirmedAt: m.AdminConfirmedAt instanceof Date ? piIso_(m.AdminConfirmedAt) : String(m.AdminConfirmedAt || '') });
  });
  return { ok: true, payments: out, now: piNowIso_() };
}

/** The shop app's admin presses Confirm: recorded on the upload (idempotent). The admin is verified by the app's own PIN; the key proves the caller is the app. */
function piAppAdminConfirm_(p) {
  if (!piAppKeyOk_(p)) return { ok: false, error: 'Not allowed.' };
  var id = String(p.uploadId || '').trim(), by = String(p.by || p.admin || '').trim().slice(0, 60);
  if (!id) return { ok: false, error: 'Missing uploadId.' };
  if (!by) return { ok: false, error: 'Missing admin name (by).' };
  var lock = LockService.getScriptLock(); lock.waitLock(30000);
  try {
    var rows = piReadAll_(PI_TAB_MSGS, PI_MSG_HEADERS);
    var m = rows.rows.filter(function (r) { return String(r.MsgID) === id && r.Kind === 'upload'; })[0];
    if (!m) return { ok: false, error: 'Upload not found.' };
    if (String(m.Status) !== 'Saved') return { ok: false, error: 'This upload is ' + m.Status + ', not saved yet.' };
    if (String(m.AdminConfirmedAt || '').trim()) return { ok: true, uploadId: id, already: true, adminConfirmedBy: String(m.AdminConfirmedBy || ''), adminConfirmedAt: m.AdminConfirmedAt instanceof Date ? piIso_(m.AdminConfirmedAt) : String(m.AdminConfirmedAt) };
    var now = piNowIso_();
    piUpdateCells_(rows.sheet, PI_MSG_HEADERS, m._row, { AdminConfirmedBy: by, AdminConfirmedAt: now });
    piAppendMsg_({ MsgID: piNewId_('S'), ChatID: m.ChatID, Time: now, Sender: 'System', Kind: 'system', Text: 'Confirmed by ' + by + ' in the shop app.', JOs: m.JOs });
    return { ok: true, uploadId: id, already: false, adminConfirmedBy: by, adminConfirmedAt: now };
  } finally { lock.releaseLock(); }
}

function piAssocAckSet_() {
  var set = {}, sh = piSs_().getSheetByName(PI_TAB_APPACK);
  if (sh && sh.getLastRow() >= 2) sh.getRange(2, 1, sh.getLastRow() - 1, 2).getValues().forEach(function (r) { if (r[0]) set[String(r[0])] = true; });
  return set;
}

function piAppAssocSince_(p) {
  if (!piAppKeyOk_(p)) return { ok: false, error: 'Not allowed.' };
  var since = String(p.since || ''), pending = p.pending === true || String(p.pending) === 'true';
  var acked = piAssocAckSet_();
  var list = piAssocAll_().filter(function (a) {
    if (pending && acked[a.id]) return false;
    return !since || a.confirmedAt > since;
  }).map(function (a) { a.acked = !!acked[a.id]; return a; });
  return { ok: true, associations: list, now: piNowIso_() };
}

function piAppAssocFor_(p) {
  if (!piAppKeyOk_(p)) return { ok: false, error: 'Not allowed.' };
  var jo = String(piParseJos_(p.jo)[0] || '');
  if (!jo) return { ok: false, error: 'Missing JO.' };
  var all = piAssocAll_();
  var covered = all.filter(function (a) { return a.jo === jo; })[0] || null;
  var covers = all.filter(function (a) { return a.mainJo === jo; }).map(function (a) { return a.jo; });
  return { ok: true, jo: jo, covered: !!covered, coveredBy: covered, covers: covers };
}

function piAppAssocAck_(p) {
  if (!piAppKeyOk_(p)) return { ok: false, error: 'Not allowed.' };
  var ids = p.ids;
  if (typeof ids === 'string') { try { ids = JSON.parse(ids); } catch (e) { ids = String(ids).split(','); } }
  if (!Array.isArray(ids)) return { ok: false, error: 'Missing ids.' };
  var lock = LockService.getScriptLock(); lock.waitLock(30000);
  try {
    var sh = piSheet_(PI_TAB_APPACK, PI_APPACK_HEADERS); sh.getRange('A:A').setNumberFormat('@');
    var have = piAssocAckSet_(), now = piNowIso_(), add = [];
    ids.forEach(function (i) { i = String(i).trim(); if (i && !have[i]) { have[i] = true; add.push([i, now]); } });
    if (add.length) sh.getRange(sh.getLastRow() + 1, 1, add.length, 2).setValues(add);
    return { ok: true, acked: add.length };
  } finally { lock.releaseLock(); }
}

// ------------------------------------------------------------------
//  Shop app (key, no staff session): appReadPayment + appDeliveryFor
//  Key = Script Property APP_PAYMENT_KEY. Make it once by running setupAppPaymentKey() in the editor (it is logged).
// ------------------------------------------------------------------
function setupAppPaymentKey() {
  var props = PropertiesService.getScriptProperties();
  var k = props.getProperty('APP_PAYMENT_KEY');
  if (!k) { k = Utilities.getUuid().replace(/-/g, '') + Utilities.getUuid().replace(/-/g, ''); props.setProperty('APP_PAYMENT_KEY', k); }
  Logger.log('APP_PAYMENT_KEY = ' + k);
  return k;
}

var PI_APP_TAIL_ROWS = 2500;     // raw GCash rows read for the app check: the newest 2500 (about the last month and more)

/** One PaymentInbox row as an object (same shape as piReadAll_ rows), or null when that row is not this message. */
function piMsgRowAt_(sh, row, msgId) {
  if (row < 2) return null;
  var v = sh.getRange(row, 1, 1, PI_MSG_HEADERS.length).getValues()[0];
  var o = { _row: row };
  PI_MSG_HEADERS.forEach(function (h, i) { o[h] = v[i]; });
  return String(o.MsgID) === String(msgId) ? o : null;
}

/** Same answer under the other field names the shop app reads, and a reason on every answer. */
function piAppAliases_(o) {
  o.reason = String(o.reason || o.error || o.message || '') || (o.ok ? 'Saved.' : 'Not saved.');
  o.chatText = o.message || '';
  o.message = o.reason; o.note = o.reason;
  if (!o.ok && !o.error) o.error = o.reason;
  o.reference = o.refNo = o.ref || ''; o.txnDate = o.date || ''; o.type = o.readType || '';
  o.name = o.sender = o.recipient = o.name || '';
  return o;
}

// ------------------------------------------------------------------
//  Shop app Master tab: appMaster {key, from?, to?, status?, limit?, history?}  READ ONLY, nothing is changed.
//  Same rows as inboxMaster (every upload in every status: Saved, NeedsReview, Rejected, ReadyToConfirm, Saving ...), with a date range.
//    from, to : Manila dates YYYY-MM-DD (inclusive, both optional)
//    status   : comma list, e.g. "Saved,NeedsReview" (optional)
//    limit    : max rows, default 2000, at most 5000
//    history  : "1" also returns the older Delivery rows that were not made in Delivery Chat (hist rows, status "History")
//  Answer: { ok, staff:[names], rows:[same fields as inboxMaster rows], count, truncated, history:[...] (only with history=1) }
// ------------------------------------------------------------------
function piAppMaster_(p) {
  if (!piAppKeyOk_(p)) return { ok: false, error: 'Not allowed.' };
  var from = /^\d{4}-\d{2}-\d{2}$/.test(String(p.from || '')) ? String(p.from) : '';
  var to = /^\d{4}-\d{2}-\d{2}$/.test(String(p.to || '')) ? String(p.to) : '';
  var want = {}, anyStatus = false;
  String(p.status || '').split(',').forEach(function (x) { x = x.trim(); if (x) { want[x] = true; anyStatus = true; } });
  var limit = Math.max(1, Math.min(5000, parseInt(p.limit, 10) || 2000));
  var inRange = function (iso) {
    if (!from && !to) return true;
    if (!iso) return false;
    var day = Utilities.formatDate(new Date(iso), 'Asia/Manila', 'yyyy-MM-dd');
    return (!from || day >= from) && (!to || day <= to);
  };
  var types = {};
  piReadAll_(PI_TAB_PINS, PI_PIN_HEADERS).rows.forEach(function (r) { var n = String(r.Username || r.Name || '').trim(); if (n) types[n] = piUserType_(r.UserType); });
  var chats = {};
  piReadAll_(PI_TAB_CHATS, PI_CHAT_HEADERS).rows.forEach(function (c) { chats[String(c.ChatID)] = c; });
  var sbWait = piSbWaitingInfo_().waiting;
  var rows = [];
  piReadAll_(PI_TAB_MSGS, PI_MSG_HEADERS).rows.forEach(function (m) {
    if (m.Kind !== 'upload' || m.Status === 'Deleted') return;
    var c = chats[String(m.ChatID)];
    if (!c || String(c.Status) === 'Deleted') return;
    var status = String(m.Status || '');
    if (anyStatus && !want[status]) return;
    var time = piIso_(m.Time);
    if (!inRange(time)) return;
    var pay = null;
    try { var arr = m.Payments ? JSON.parse(m.Payments) : []; pay = arr[0] || null; } catch (e) { /* ignore */ }
    var who = String(m.Sender || '');
    rows.push({ msgId: m.MsgID, chatId: m.ChatID, time: time, uploader: who, userType: types[who] || 'staff',
      jos: String(m.JOs), customer: String(m.Customer || c.Customer || ''), ref: pay ? String(pay.ref || '') : '',
      amount: pay && pay.amount !== undefined && pay.amount !== '' ? Number(pay.amount) : null, paymentType: String(m.PaymentType || (pay ? pay.paymentType : '') || ''), paymentTypeLabel: piPayLabel_(String(m.PaymentType || (pay ? pay.paymentType : '') || '')),
      serviceType: String(m.ServiceType || ''), status: status, confirmedBy: String(m.ConfirmedBy || ''), note: String(m.Note || ''), sheetWait: !!sbWait[String(m.MsgID)],
      pictureIds: m.PictureIDs ? String(m.PictureIDs).split(',') : [] });
  });
  rows.sort(function (a, b) { return a.time < b.time ? 1 : -1; });
  var out = { ok: true, staff: Object.keys(types).sort(), count: rows.length, truncated: rows.length > limit, rows: rows.slice(0, limit) };
  if (String(p.history || '') === '1') {
    var h = piMasterHistory_({}, { userType: 'admin' });
    out.history = h && h.result === 'success' ? (h.rows || []).filter(function (r) { return inRange(r.time); }).slice(0, limit) : [];
  }
  return out;
}

function piAppKeyOk_(p) {
  var k = PropertiesService.getScriptProperties().getProperty('APP_PAYMENT_KEY');
  var g = String(p.key || '');
  if (!k || g.length !== k.length) return false;
  var d = 0;
  for (var i = 0; i < k.length; i++) d |= k.charCodeAt(i) ^ g.charCodeAt(i);
  return d === 0;
}

function piAppReadPayment_(p, preRead) {
  if (!piAppKeyOk_(p)) return { ok: false, error: 'Not allowed.' };
  var jo = piParseJos_(p.jo)[0];
  var type = String(p.type || '');
  if (!jo) return { ok: false, error: 'Missing JO.' };
  if (type !== 'G-Cash' && type !== 'Other Online Banking') return { ok: false, error: 'type must be G-Cash or Other Online Banking.' };
  if (!p.f0) return { ok: false, error: 'Missing screenshot.' };
  var pre = null;
  if (preRead) {                 // appSavePayment: the app's own read of the screenshot
    var rd = {};
    try { rd = typeof p.read === 'string' ? JSON.parse(p.read) : (p.read || {}); } catch (er) { rd = {}; }      // read = {ref,date,amount,readType,bank,account} (a JSON string in the form field), or the same fields flat
    var pick = function (k) { return rd[k] !== undefined && rd[k] !== null && rd[k] !== '' ? rd[k] : p[k]; };
    var preRef = String(pick('ref') || '').replace(/\s+/g, ''), preAmt = parseFloat(pick('amount'));
    if (!(preAmt > 0)) return { ok: false, error: 'Missing amount.' };
    pre = { amount: preAmt, fullRefNo: preRef, shortRefNo: type === 'G-Cash' ? preRef.replace(/\D/g, '').slice(-6) : preRef,
      paymentType: String(pick('readType') || type), transactionDate: String(pick('date') || '').replace('T', ' ').slice(0, 19) };
    p.bank = pick('bank') || ''; p.account = pick('account') || '';
  }
  var staff = String(p.staff || '').trim() || 'Shop app';
  var uploadId = String(p.uploadId || '').replace(/[^A-Za-z0-9_-]/g, '') || piNewId_('A');
  var sess = { name: staff, userType: 'staff' };
  var T0 = Date.now(), tm = {};
  PI_TIMES = {};
  var up;
  PI_APP_CALL = true; PI_PRE_READ = pre;
  try {
    up = piUpload_({ uploadId: uploadId, jos: jo, serviceType: 'Delivery', paymentType: type === 'Other Online Banking' ? 'Other Online Payment' : 'G-Cash',
      nfiles: '1', f0: p.f0, m0: p.m0 || 'image/jpeg', note: 'Paid in the shop app' }, sess);
  } finally { PI_APP_CALL = false; }
  tm.upload = Date.now() - T0; var T1 = Date.now();
  if (!up || up.result === 'error' || up.result === 'notfound' || up.result === 'blocked') {
    var em = (up && (up.error || up.message)) || 'Upload failed.';
    return { ok: false, error: em, reason: em, verdict: 'ERR', status: 'NotSaved', uploadId: uploadId, date: '', ref: '', amount: 0, account: '', bank: '', readType: '', timingsMs: { total: Date.now() - T0 } };
  }

  var msh = piSheet_(PI_TAB_MSGS, PI_MSG_HEADERS);
  var rows = { sheet: msh };
  var m = piMsgRowAt_(msh, msh.getLastRow(), uploadId);          // the new row is the last one: read just that row
  if (!m) { var all = piReadAll_(PI_TAB_MSGS, PI_MSG_HEADERS); m = all.rows.filter(function (r) { return String(r.MsgID) === uploadId; })[0]; }
  if (!m) return { ok: false, error: 'Upload not found.', reason: 'Upload not found.', verdict: 'ERR', status: 'NotSaved', uploadId: uploadId, date: '', ref: '', amount: 0, account: '', bank: '', readType: '' };
  PI_LAST_TEXT = '';
  try { if (String(m.Status) === 'Queued') { piProcessOne_(msh, m); } }      // read now, not on the 60 s queue
  finally { PI_PRE_READ = null; }
  tm.read = Date.now() - T1; var T2 = Date.now();
  m = piMsgRowAt_(msh, m._row, uploadId) || m;
  var status = String(m.Status);
  var pays = []; try { pays = m.Payments ? JSON.parse(m.Payments) : []; } catch (e) { pays = []; }
  var reads = []; try { reads = m.AIRead ? JSON.parse(m.AIRead) : []; } catch (e2) { reads = []; }
  var pay = pays[0] || {};
  var r0 = reads[0] || {};
  var out = { ok: false, uploadId: uploadId, status: status, date: pay.transactionDate || r0.transactionDate || '', ref: pay.ref || '', amount: pay.amount || parseFloat(r0.amount) || 0,
    account: String(p.account || ''), bank: String(p.bank || ''), readType: pay.readType || r0.paymentType || '', verdict: '', reason: '', reviewReasons: [], message: '', customer: String(m.Customer || ''), joAmount: 0 };
  try { var jb = piLookupJo_(jo); if (jb) { out.joAmount = jb.amount || 0; if (!out.customer) out.customer = jb.customer || ''; } } catch (ej) { /* optional */ }
  out.message = status === 'ReadyToConfirm' ? '' : String(PI_LAST_TEXT || m.LastError || '');
  var rm = /Needs review first:\n([\s\S]*)$/.exec(out.message);
  if (rm) out.reviewReasons = rm[1].split('\n').map(function (x) { return x.replace(/^- /, '').trim(); }).filter(String);
  if (!pays.length || /^NOREF/i.test(String(pay.ref))) {
    out.verdict = 'NF'; out.reason = (out.message && out.message.replace(/\s+/g, ' ').trim()) || (status === 'Failed' || status === 'Rejected' ? String(m.LastError || 'Could not read the screenshot.') : 'No reference number could be read.');
    out.timingsMs = { total: Date.now() - T0 };
    return out;
  }
  var v;
  try {
    var upT = new Date(piIso_(m.Time));
    var day = new Date(upT.getFullYear(), upT.getMonth(), upT.getDate());
    var cachedIdx = piTime_('rawindex', function () { return piRefIndexCached_(false); });
    var wasBuilt = PI_IDX_BUILT;
    v = piRefVerifyOne_(cachedIdx, pay.ref, Number(pay.amount), String(pay.paymentType || type), day);
    if (v.s !== 'OK' && v.s !== 'OK6' && !wasBuilt) {       // a miss may only mean the cache is older than the raw tabs: look again with fresh rows before saying so
      v = piRefVerifyOne_(piTime_('rawindex_fresh', function () { return piRefIndexCached_(true); }), pay.ref, Number(pay.amount), String(pay.paymentType || type), day);
    }
  } catch (e3) { v = { s: 'WAIT', f: 'Raw data check failed: ' + e3 }; }
  tm.verify = Date.now() - T2; var T3 = Date.now();
  out.verdict = v.s;
  out.reason = ({ OK: 'Matches the raw ' + (v.src || 'GCash') + ' report.', OK6: 'Matches the raw report by its last 6 digits.', WAIT: 'The raw report does not cover this date yet.',
    AMT: 'Ref found in the raw report but the amount differs (raw ' + v.a + ', receipt ' + out.amount + ').', TYPO: 'Ref looks like a typo of raw ref ' + (v.f || '') + '.',
    NF: 'Ref not found in the raw GCash / bank reports.' })[v.s] || '';
  var accepted = v.s === 'OK' || v.s === 'OK6' || v.s === 'WAIT';
  if (accepted && status === 'ReadyToConfirm') {
    var c = piConfirm_({ uploadId: uploadId, decision: 'confirm' }, sess);
    out.ok = c.result === 'success';
    if (!out.ok) { out.reason = c.error || 'Could not save.'; }
  } else if (accepted) {
    out.reason = (out.reviewReasons.length ? out.reviewReasons.join(' ') : (out.message || 'Needs a review first (' + status + ').')) + ' (the raw check itself: ' + out.reason + ')';
  } else if (status === 'ReadyToConfirm') {
    var lock = LockService.getScriptLock(); lock.waitLock(30000); PI_LOCK_HELD = true;
    try { piFinish_(msh, m, 'NeedsReview', 'Shop app payment: raw data check says ' + v.s + '. Sent for review.', { ReviewNote: out.reason }); }
    finally { PI_LOCK_HELD = false; lock.releaseLock(); }
  }
  if (!accepted) {
    out.reason = out.reason + (out.reviewReasons.length ? ' ' + out.reviewReasons.join(' ') : '');
    out.reviewReasons.unshift('Raw check: ' + v.s);
  }
  if (!out.reason) out.reason = out.ok ? 'Saved.' : 'Needs a review (' + status + ').';
  tm.save = Date.now() - T3; tm.total = Date.now() - T0;
  out.status = accepted && out.ok ? 'Saved' : (accepted ? status : 'NeedsReview');
  for (var tk in PI_TIMES) tm[tk] = PI_TIMES[tk];
  out.timingsMs = tm;
  console.log('appReadPayment timings ' + JSON.stringify(tm));
  return out;
}

function piAppDeliveryFor_(p) {
  if (!piAppKeyOk_(p)) return { ok: false, error: 'Not allowed.' };
  var jo = String(piParseJos_(p.jo)[0] || '');
  if (!jo) return { ok: false, error: 'Missing JO.' };
  if (dmOn_()) return dmAppDeliveryFor_(jo);
  var d = piDeliverySheet_();
  var sh = d.sheet, norm = d.norm, jorIdx = norm.indexOf('jor'); if (jorIdx < 0) jorIdx = 0;
  var last = sh.getLastRow();
  var rows = [];
  if (last >= 2) {
    var all = sh.getRange(2, 1, last - 1, d.headers.length).getValues();
    var at = function (row, name) { var k = norm.indexOf(name); return k > -1 && row[k] !== undefined ? String(row[k]).trim() : ''; };
    all.forEach(function (r) {
      if (String(r[jorIdx]).trim() !== jo) return;
      var ref = at(r, 'gcashinfo');
      var pics = ['media', 'media2', 'media3'].map(function (n) { return at(r, n); }).filter(String);
      rows.push({ ref: ref, paymentType: at(r, 'paymenttype'), amount: at(r, 'gcashtransamount'), date: at(r, 'transactiondate'), hasPicture: pics.length > 0, hasRef: !!ref && !/^NOREF/i.test(ref),
        validated: false, servicetype: at(r, 'servicetype'), staff: at(r, 'deliverystaff') });
    });
  }
  // payments saved in Supabase that are not in the Delivery tab yet
  try {
    piSbWaitingForJo_(jo).forEach(function (w) {
      var wref = String(w.ref || ''), noRef = !wref || /^NOREF/i.test(wref);
      var wv = w.vals || {}, wp = wv.pay || {};
      var blank = rows.filter(function (r) { return !r.hasRef; })[0];
      var item = { ref: wref, paymentType: String(w.payment_type || ''), amount: String(w.amount || ''), date: String(wp.transactionDate || ''), hasPicture: !!(wv.pictureUrls && wv.pictureUrls.length),
        hasRef: !noRef, validated: false, servicetype: String(wv.svc || ''), staff: String(w.who || ''), pending: true };
      if (blank && !noRef) { for (var ik in item) blank[ik] = item[ik]; } else rows.push(item);
    });
  } catch (esb) { Logger.log('appDeliveryFor sb ' + esb); }
  // "validated" = the ref matches the raw GCash / bank data
  try {
    var idx = null;
    rows.forEach(function (r) {
      if (!r.hasRef) return;
      if (!idx) idx = piRefIndexCached_(false);      // newest rows only, from the cache (the full tabs take 37 s); older refs show NF here
      var v = piRefVerifyOne_(idx, r.ref, Number(r.amount) || null, r.paymentType, null);
      r.verdict = v.s; r.validated = v.s === 'OK' || v.s === 'OK6';
    });
  } catch (e) { Logger.log('appDeliveryFor verify: ' + e); }
  return { ok: true, jo: jo, rows: rows };
}


/** Editor only: times each stage of an app payment read (no data is changed except the JO lookup cache). Run it and read the log. */
function inboxTimeStages() {
  var out = [];
  var t = function (name, fn) { var a = Date.now(); var r; try { r = fn(); } catch (e) { r = 'ERR ' + e; } out.push(name + ': ' + (Date.now() - a) + ' ms'); return r; };
  CacheService.getScriptCache().remove('pi_jb2_50328');
  t('JO lookup (uncached, 50328)', function () { return piJoBasic_('50328'); });
  t('JO lookup (cached)', function () { return piJoBasic_('50328'); });
  t('Delivery info', function () { return piDeliveryInfo_('50328'); });
  t('Dup check (lookup web app)', function () { return piDupCheck_('8048753584804', ['50328']); });
  t('Raw index (tail 2500)', function () { return piRefIndex_(2500); });
  t('Raw index (full)', function () { return piRefIndex_(); });
  t('Read all messages', function () { return piReadAll_(PI_TAB_MSGS, PI_MSG_HEADERS).rows.length; });
  t('Read all chats', function () { return piReadAll_(PI_TAB_CHATS, PI_CHAT_HEADERS).rows.length; });
  t('Get project triggers', function () { return ScriptApp.getProjectTriggers().length; });
  t('Upload folder', function () { return piGetUploadFolder_().getId(); });
  var png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
  t('Gemini on a blank image', function () { return analyzeGcashScreenshot(png, 'image/png', true).getContent().slice(0, 80); });
  Logger.log(out.join('\n'));
}


/** Editor only: the last 8 PaymentInbox rows (time, who, JO, status, error, first line of the text), to see what the shop app calls did. */
function inboxPeek() {
  var all = piReadAll_(PI_TAB_MSGS, PI_MSG_HEADERS).rows.slice(-8);
  Logger.log(all.map(function (m) {
    return [piIso_(m.Time), m.Sender, m.Kind, m.JOs, m.Status, m.PaymentType, String(m.LastError || '').slice(0, 120), String(m.Text || '').replace(/\n/g, ' / ').slice(0, 200), String(m.AIRead || '').slice(0, 220)].join(' | ');
  }).join('\n'));
}
