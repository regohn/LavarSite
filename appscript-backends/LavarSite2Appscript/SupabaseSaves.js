// ------------------------------------------------------------------
//  Delivery Chat saves to Supabase first, a timer copies them into the Delivery tab in one batch.
//  Why: every write to the Delivery tab makes Google Sheets recalculate the tabs that read it (40-100 s). One batch = one recalculation.
//
//  Switched on by two Script Properties (typed by Willmar in the Apps Script editor, never in chat, files or PRs):
//    SUPABASE_URL          e.g. https://pylswvoyjebxvdlicqms.supabase.co
//    SUPABASE_SERVICE_KEY  the service_role / secret key
//  Switched off again with Script Property pi_sb_off = 1. Without the two properties nothing here runs and Delivery Chat saves as before.
//  Any Supabase error while saving falls back to the old sheet queue (piQueueSave_), so a Confirm never fails because of Supabase.
//
//  Table public.delivery_chat_saves: one row per write unit. kind 'pay' = a payment for the JO's Delivery row (filled or new),
//  kind 'attach' = give the same ref to another JO typed together. status waiting -> copying -> copied (or failed / undone).
// ------------------------------------------------------------------
var PI_SB_TABLE = 'delivery_chat_saves';
var PI_SB_FAST_MS = 100000;          // timer gate: about every 2 minutes (the Apps Script trigger itself fires every minute)
var PI_SB_SLOW_MS = 570000;          // after the daily trigger budget is used: every 10 minutes
var PI_SB_DAILY_SECS = 3600;         // 60 of the 90 trigger minutes a day that a gmail.com account has

function piSbEnabled_() {
  var P = PropertiesService.getScriptProperties();
  return !!(P.getProperty('SUPABASE_URL') && P.getProperty('SUPABASE_SERVICE_KEY')) && P.getProperty('pi_sb_off') !== '1';
}

/** One PostgREST call. Returns { code, data, text }. Never throws for an HTTP error, only for a network failure. */
function piSbCall_(method, path, body, prefer) {
  var P = PropertiesService.getScriptProperties();
  var key = P.getProperty('SUPABASE_SERVICE_KEY');
  var headers = { apikey: key };
  if (/^eyJ/.test(key)) headers.Authorization = 'Bearer ' + key;       // legacy JWT keys; the new secret keys go in apikey only
  if (prefer) headers.Prefer = prefer;
  var opt = { method: method, headers: headers, muteHttpExceptions: true, contentType: 'application/json' };
  if (body !== undefined && body !== null) opt.payload = JSON.stringify(body);
  var r = UrlFetchApp.fetch(P.getProperty('SUPABASE_URL').replace(/\/+$/, '') + '/rest/v1/' + path, opt);
  var text = r.getContentText(), data = null;
  try { data = text ? JSON.parse(text) : null; } catch (e) { data = null; }
  return { code: r.getResponseCode(), data: data, text: text };
}

function piSbEnc_(s) { return encodeURIComponent(String(s)); }

// ------------------------------------------------------------------
//  Reads used by the checks (a failure here is logged and ignored: the unique index on ref is the backstop at insert time)
// ------------------------------------------------------------------
/** Pay rows that are not on the sheet yet: [{jo, ref, payment_type, amount, who, vals}] */
function piSbWaitingPay_(filter) {
  try {
    var r = piSbCall_('get', PI_SB_TABLE + '?select=jo,ref,payment_type,amount,who,vals,created_at&kind=eq.pay&status=in.(waiting,copying)&' + filter + '&order=created_at.asc');
    return r.code === 200 && r.data ? r.data : [];
  } catch (e) { Logger.log('piSbWaitingPay_ ' + e); return []; }
}

/** A ref that is waiting for the sheet on another JO: { jor, customer } or null. */
function piSbDupRef_(ref, ownJos) {
  if (!piSbEnabled_() || !ref || ref === '000000') return null;
  var rows = piSbWaitingPay_('ref_lc=eq.' + piSbEnc_(String(ref).trim().toLowerCase()));
  var own = (ownJos || []).map(function (x) { return String(x).replace(/^#/, '').trim().toLowerCase(); });
  for (var i = 0; i < rows.length; i++) {
    if (own.indexOf(String(rows[i].jo).replace(/^#/, '').trim().toLowerCase()) < 0) return { jor: rows[i].jo, customer: '' };
  }
  return null;
}

/** Waiting pay rows of one JO (for piDeliveryInfo_ and appDeliveryFor). */
function piSbWaitingForJo_(jo) {
  if (!piSbEnabled_()) return [];
  return piSbWaitingPay_('jo=eq.' + piSbEnc_(String(jo).replace(/^#/, '').trim()));
}

/** JO -> ref of the waiting pay rows (for piDeliveryRefMap_). */
function piSbRefMap_(map) {
  if (!piSbEnabled_()) return map;
  piSbWaitingPay_('no_pay=eq.false').forEach(function (r) { if (r.jo && r.ref && !/^NOREF/i.test(r.ref)) map[String(r.jo).trim()] = String(r.ref).trim(); });
  return map;
}

/** How many saves are waiting for the sheet, and the age in minutes of the oldest. Used by the Master view tag and the 9 PM email. */
function piSbWaitingInfo_() {
  var out = { waiting: {}, failed: [], oldestMin: 0 };
  if (!piSbEnabled_()) return out;
  try {
    var r = piSbCall_('get', PI_SB_TABLE + '?select=msg_id,status,created_at,error&status=in.(waiting,copying,failed)&order=created_at.asc');
    (r.data || []).forEach(function (x) {
      if (x.status === 'failed') { out.failed.push(x.msg_id); return; }
      out.waiting[x.msg_id] = true;
      var age = Math.round((Date.now() - new Date(x.created_at).getTime()) / 60000);
      if (age > out.oldestMin) out.oldestMin = age;
    });
  } catch (e) { Logger.log('piSbWaitingInfo_ ' + e); }
  return out;
}

// ------------------------------------------------------------------
//  Confirm: turn the upload into write jobs and insert them. Mirrors piSave_ without touching the Delivery tab.
// ------------------------------------------------------------------
/** The write jobs of a confirmed upload (same rules as piSave_). Reads nothing from the Delivery tab. */
function piSbBuildOps_(sh, m, who) {
  var payments = JSON.parse(m.Payments || '[]');
  var flags = JSON.parse(m.Flags || '[]');
  piHealExtraJos_(sh, m);
  var jos = piParseJos_(m.JOs);
  var fileIds = String(m.PictureIDs).split(',').filter(String);
  var pictureUrls = fileIds.map(function (id) { return 'https://drive.google.com/file/d/' + id + '/view'; });
  var svc = PI_SERVICE_TYPES.indexOf(String(m.ServiceType)) > -1 ? String(m.ServiceType) : 'Delivery';
  var customer = String(m.Customer || '');
  var primary = jos[0];
  var ops = [];
  if (payments[0].noPay) {
    jos.forEach(function (jo) {
      ops.push({ kind: 'pay', jo: jo, vals: { customer: jo === primary ? customer : '', lookupCustomer: jo !== primary, pay: payments[0], flags: flags, pictureUrls: pictureUrls,
        note: String(m.Note || ''), svc: svc } });
    });
  } else {
    payments.forEach(function (pay, idx) {
      ops.push({ kind: 'pay', jo: primary, vals: { customer: customer, pay: pay, flags: flags,
        pictureUrls: idx === 0 ? pictureUrls : (pictureUrls.slice(idx, idx + 1).length ? pictureUrls.slice(idx, idx + 1) : pictureUrls.slice(0, 1)), note: String(m.Note || ''), svc: svc } });
    });
    jos.slice(1).forEach(function (jo) { ops.push({ kind: 'attach', jo: jo, vals: { pay: payments[0] } }); });
  }
  return { ops: ops, jos: jos };
}

/**
 * Inserts the jobs of this Confirm. Returns { ok:true } or { dup:{jor} } (ref already waiting on another JO) or { ok:false } (use the old sheet queue).
 * Caller holds the script lock.
 */
function piSbQueueSave_(sh, m, who) {
  try {
    var b = piSbBuildOps_(sh, m, who);
    var created = new Date();
    var rows = b.ops.map(function (op, i) {
      var pay = op.vals.pay || {};
      var noPay = !!pay.noPay;
      var ref = op.kind === 'attach' || !noPay ? String(pay.ref || '') : '';
      return { uid: String(m.MsgID) + ':' + i, msg_id: String(m.MsgID), seq: i, kind: op.kind, jo: String(op.jo), jos: b.jos.join(','),
        ref: ref, ref_lc: ref ? ref.trim().toLowerCase() : null, amount: noPay ? null : (Number(pay.amount) || null), payment_type: String(pay.paymentType || ''),
        no_pay: noPay, who: who, vals: op.vals, status: 'waiting', created_at: created.toISOString() };
    });
    var r = piSbCall_('post', PI_SB_TABLE, rows, 'return=minimal');
    if (r.code === 201 || r.code === 200 || r.code === 204) {
      PropertiesService.getScriptProperties().setProperty('pi_sb_pending', '1');
      return { ok: true, created: created.getTime() };
    }
    if (r.code === 409) {          // unique index on ref: the same ref is waiting for another JO (or this upload was already inserted)
      var again = piSbCall_('get', PI_SB_TABLE + '?select=uid&msg_id=eq.' + piSbEnc_(String(m.MsgID)));
      if (again.data && again.data.length) { PropertiesService.getScriptProperties().setProperty('pi_sb_pending', '1'); return { ok: true, created: created.getTime() }; }
      var pay0 = b.ops[0].vals.pay || {};
      var dup = piSbDupRef_(pay0.ref, b.jos);
      if (dup) return { dup: dup };
      return { ok: false };
    }
    Logger.log('piSbQueueSave_ HTTP ' + r.code + ' ' + r.text);
    return { ok: false };
  } catch (e) {
    Logger.log('piSbQueueSave_ ' + e);
    return { ok: false };
  }
}

// ------------------------------------------------------------------
//  The timer: copies waiting saves into the Delivery tab in one batch
// ------------------------------------------------------------------
function piSbDay_() { return Utilities.formatDate(new Date(), 'Asia/Manila', 'yyyyMMdd'); }

function piSbSlow_(P) {
  var v = String(P.getProperty('pi_sb_secs') || '').split(':');
  return v[0] === piSbDay_() && (parseFloat(v[1]) || 0) > PI_SB_DAILY_SECS;
}

function piSbAddSecs_(P, secs) {
  var v = String(P.getProperty('pi_sb_secs') || '').split(':');
  var cur = v[0] === piSbDay_() ? (parseFloat(v[1]) || 0) : 0;
  P.setProperty('pi_sb_secs', piSbDay_() + ':' + (cur + secs));
}

/** Free Supabase projects pause after 7 idle days: one tiny read a day keeps it awake. */
function piSbKeepAlive_(P) {
  var day = piSbDay_();
  if (P.getProperty('pi_sb_keep') === day) return;
  try { var r = piSbCall_('get', PI_SB_TABLE + '?select=uid&limit=1'); if (r.code === 200) P.setProperty('pi_sb_keep', day); } catch (e) { Logger.log('keepalive ' + e); }
}

/** Trigger handler (every minute; it gates itself to about every 2 minutes, every 10 minutes after the daily budget). */
function piSbCopyToSheet() {
  var P = PropertiesService.getScriptProperties();
  if (!piSbEnabled_()) return;
  piSbKeepAlive_(P);
  if (P.getProperty('pi_sb_pending') !== '1') return;
  var t0 = Date.now();
  if (t0 - (parseInt(P.getProperty('pi_sb_last'), 10) || 0) < (piSbSlow_(P) ? PI_SB_SLOW_MS : PI_SB_FAST_MS)) return;
  var lock = LockService.getUserLock();                      // same lock as piRunQueuedSaves: only one Delivery writer at a time
  try { lock.waitLock(5000); } catch (e) { return; }
  try {
    P.setProperty('pi_sb_last', String(t0));
    P.setProperty('pi_sb_pending', '');                       // cleared first: an insert during this run sets it again
    try { piSbRun_(); }
    catch (err) { Logger.log('piSbRun_ ' + err); P.setProperty('pi_sb_pending', '1'); }
  } finally {
    piSbAddSecs_(P, (Date.now() - t0) / 1000);
    lock.releaseLock();
  }
}

function piSbPatch_(filter, body) { return piSbCall_('patch', PI_SB_TABLE + '?' + filter, body, 'return=representation'); }

function piSbRun_() {
  var P = PropertiesService.getScriptProperties();
  var runStart = Date.now();
  // saves stuck in 'copying' (an earlier run died): try them again, the apply step skips rows that are already on the sheet
  piSbPatch_('status=eq.copying&claimed_at=lt.' + piSbEnc_(new Date(Date.now() - 10 * 60000).toISOString()), { status: 'waiting' });
  var claimed = piSbPatch_('status=eq.waiting', { status: 'copying', claimed_at: new Date().toISOString() });
  if (claimed.code !== 200 || !claimed.data || !claimed.data.length) return;
  var rows = claimed.data.sort(function (a, b) { return a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : (a.seq - b.seq); });
  PI_TIMES = {};

  var res;
  try { res = piTime_('plan', function () { return piSbPlan_(rows); }); }
  catch (e) {
    // nothing was written yet: try again next run, give up after 3 tries
    rows.forEach(function (r) {
      var att = (r.attempts || 0) + 1;
      piSbPatch_('uid=eq.' + piSbEnc_(r.uid), { status: att >= 3 ? 'failed' : 'waiting', attempts: att, error: String(e && e.message ? e.message : e).slice(0, 500) });
    });
    P.setProperty('pi_sb_pending', '1');
    piSbReportFailed_(rows.filter(function (r) { return (r.attempts || 0) + 1 >= 3; }), String(e && e.message ? e.message : e));
    return;
  }
  try { piTime_('write', function () { piSbWrite_(res); }); }
  catch (e2) {
    rows.forEach(function (r) { piSbPatch_('uid=eq.' + piSbEnc_(r.uid), { status: 'failed', error: String(e2 && e2.message ? e2.message : e2).slice(0, 500) }); });
    piSbReportFailed_(rows, String(e2 && e2.message ? e2.message : e2));
    return;
  }
  try { piTime_('ds_sync', function () { dsSyncRows(res.results.map(function (x) { return x.row; }).filter(Boolean)); }); } catch (eDs) { Logger.log('dsSync ' + eDs); }   // side-by-side copy in public.deliveries, never blocks
  var now = new Date().toISOString();
  res.results.forEach(function (x) { piSbPatch_('uid=eq.' + piSbEnc_(x.uid), { status: 'copied', copied_at: now, sheet_row: x.row || null, delivery_uid: x.deliveryUid || null }); });
  piSbFinishChats_(res, runStart);
}

/** Chat side: a failed copy puts the upload back to Confirm, like the old queue did. */
function piSbReportFailed_(rows, text) {
  try {
    var seen = {};
    var all = piReadAll_(PI_TAB_MSGS, PI_MSG_HEADERS);
    rows.forEach(function (r) {
      if (seen[r.msg_id]) return; seen[r.msg_id] = true;
      var m = all.rows.filter(function (x) { return String(x.MsgID) === String(r.msg_id); })[0];
      if (m && String(m.Status) === 'Saved' && !String(m.DeliveryUID || '')) piFinish_(all.sheet, m, 'ReadyToConfirm', 'The Delivery row was not written. ' + text + '\nPlease press Confirm again.', { ConfirmedBy: '', ConfirmedAt: '' });
    });
  } catch (e) { Logger.log('piSbReportFailed_ ' + e); }
}

/** Reads the Delivery tab once and works out, for every claimed row, what to write. Writes nothing. */
function piSbPlan_(rows) {
  var d = piDeliverySheet_();
  var sh = d.sheet, norm = d.norm;
  var col = function (name) { return norm.indexOf(name); };
  var jorIdx = col('jor'); if (jorIdx < 0) jorIdx = 0;
  var refIdx = col('gcashinfo'), uidIdx = col('uniqueid');
  var mediaIdx = ['media', 'media2', 'media3'].map(col).filter(function (i) { return i > -1; });
  var cmIdx = col('comments');
  var last = sh.getLastRow();
  var n = Math.max(last - 1, 0);
  var colVals = function (i) { return i > -1 && n ? sh.getRange(2, i + 1, n, 1).getValues().map(function (r) { return r[0]; }) : []; };
  var jorCol = colVals(jorIdx), refCol = colVals(refIdx), uidCol = colVals(uidIdx), cmCol = colVals(cmIdx);
  var mediaCols = mediaIdx.map(colVals);
  var rowOfJo = {};                                   // first sheet row of each JO, as piFindDeliveryRow_ finds it
  jorCol.forEach(function (v, i) { var k = String(v).trim(); if (k && rowOfJo[k] === undefined) rowOfJo[k] = i; });
  var rowOfUid = {};
  uidCol.forEach(function (v, i) { var k = String(v).trim(); if (k) rowOfUid[k] = i; });

  var plan = { d: d, newRows: [], cells: [], results: [], msgs: {}, mediaIdx: mediaIdx };
  var pending = {};                                   // JO -> index into plan.newRows, for a row created earlier in this same batch
  var msgOf = function (r) { return plan.msgs[r.msg_id] || (plan.msgs[r.msg_id] = { lines: [], uids: [], problems: [], who: r.who, jos: r.jos, rows: [] }); };
  var setCell = function (rowI, ci, v) { plan.cells.push({ row: rowI + 2, ci: ci, v: v }); };

  rows.forEach(function (r) {
    var msg = msgOf(r);
    msg.rows.push(r);
    var v = r.vals || {};
    var pay = v.pay || {};
    var jo = String(r.jo).trim();
    if (r.kind === 'attach') {
      var ai = pending[jo] !== undefined ? -1 : (rowOfJo[jo] === undefined ? -2 : rowOfJo[jo]);
      var base = pending[jo] !== undefined ? plan.newRows[pending[jo]] : null;
      var cur = base ? String(base.gcashinfo || '') : (ai >= 0 ? String(refCol[ai] == null ? '' : refCol[ai]).trim() : '');
      if (ai === -2 && !base) { msg.problems.push('JO ' + jo + ': Target JO# ' + jo + ' not found in the Delivery tab'); plan.results.push({ uid: r.uid }); return; }
      if (cur === pay.ref) { plan.results.push({ uid: r.uid }); return; }
      if (cur !== '' && !/^NOREF/i.test(cur)) { msg.problems.push('JO ' + jo + ': already has ref ' + cur); plan.results.push({ uid: r.uid }); return; }
      if (base) base.gcashinfo = pay.ref; else { setCell(ai, refIdx, piSbText_(pay.ref)); refCol[ai] = pay.ref; }
      msg.lines.push('JO ' + jo + ' \u00b7 ref ' + pay.ref + ' attached');
      plan.results.push({ uid: r.uid, row: base ? 0 : ai + 2 });
      return;
    }

    // kind 'pay': same rules as piWritePayment_
    var customer = String(v.customer || '');
    if (v.lookupCustomer) { try { var bi = piJoBasic_(jo); if (bi) customer = bi.customer; } catch (e) { /* keep */ } }
    var noPay = !!pay.noPay;
    var values = {
      paymenttype: pay.paymentType, gcashinfo: pay.ref, gcashtransamount: pay.amount || '', transactiondate: pay.transactionDate || '',
      amountmismatchflag: piFlagText_(v.flags || [], 'AmountMismatch'), dateanomalyflag: piFlagText_(v.flags || [], 'DateBeforeJO'),
      oldreceiptflag: piFlagText_(v.flags || [], 'OldReceipt'), toolname: PI_TOOL_NAME
    };
    if (noPay) values = { paymenttype: pay.paymentType, toolname: PI_TOOL_NAME };
    var addText = ['Payment upload by ' + r.who + ' (Payment Inbox)', v.note ? 'Note: ' + v.note : ''].filter(String).join('. ');
    var label = noPay ? 'JO ' + jo + ' \u00b7 ' + piPayLabel_(pay.paymentType) : 'JO ' + jo + ' \u00b7 ' + pay.ref + ' \u00b7 ' + piPeso_(pay.amount);
    var pics = (v.pictureUrls || []).slice();

    var deterministicUid = piSbUid_(r);
    if (rowOfUid[deterministicUid] !== undefined) {      // an earlier run already wrote this row (it died before marking it copied)
      msg.uids.push(deterministicUid); msg.lines.push(label + ' (already on row ' + (rowOfUid[deterministicUid] + 2) + ')');
      plan.results.push({ uid: r.uid, row: rowOfUid[deterministicUid] + 2, deliveryUid: deterministicUid });
      return;
    }

    var pi = pending[jo];
    var ri = pi !== undefined ? -1 : (rowOfJo[jo] === undefined ? -1 : rowOfJo[jo]);
    var existingRef = pi !== undefined ? String(plan.newRows[pi].gcashinfo || '').trim() : (ri > -1 && refIdx > -1 ? String(refCol[ri] == null ? '' : refCol[ri]).trim() : '');
    var haveRow = pi !== undefined || ri > -1;
    if (haveRow && (noPay || existingRef === '' || existingRef === pay.ref || /^NOREF/i.test(existingRef))) {
      // fill the payment columns of the JO's existing row
      if (pi !== undefined) {
        var nb = plan.newRows[pi];
        for (var k in values) nb[k] = values[k];
        ['media', 'media2', 'media3'].forEach(function (mk) { if (pics.length && !String(nb[mk] || '').trim()) nb[mk] = pics.shift(); });
        nb.comments = nb.comments ? nb.comments + ' | ' + addText : addText;
        msg.uids.push(nb.uniqueid);
        msg.lines.push(label + ' (new row)');
        plan.results.push({ uid: r.uid, row: 0, deliveryUid: nb.uniqueid });
        return;
      }
      for (var key in values) {
        var ci = col(key);
        if (ci < 0) continue;
        setCell(ri, ci, key === 'gcashinfo' ? piSbText_(values[key]) : values[key]);
        if (key === 'gcashinfo') refCol[ri] = values[key];
      }
      mediaIdx.forEach(function (mi, j) {
        if (!pics.length) return;
        if (String(mediaCols[j][ri] == null ? '' : mediaCols[j][ri]).trim() === '') { var u = pics.shift(); setCell(ri, mi, u); mediaCols[j][ri] = u; }
      });
      if (cmIdx > -1) {
        var oldC = String(cmCol[ri] == null ? '' : cmCol[ri]).trim();
        var newC = oldC ? oldC + ' | ' + addText : addText;
        setCell(ri, cmIdx, newC); cmCol[ri] = newC;
      }
      var fuid = uidIdx > -1 ? String(uidCol[ri] == null ? '' : uidCol[ri]) : '';
      msg.uids.push(fuid);
      msg.lines.push(label + ' (updated row ' + (ri + 2) + (pics.length ? ', ' + pics.length + ' picture(s) did not fit, see PaymentInbox tab' : '') + ')');
      plan.results.push({ uid: r.uid, row: ri + 2, deliveryUid: fuid });
      return;
    }

    // new row
    var uid = deterministicUid;
    var nr = {
      timestamp: new Date(r.created_at), uniqueid: uid, jor: jo, customername: customer, servicetype: v.svc || 'Delivery', deliverystaff: r.who,
      comments: addText, media: pics[0] || '', media2: pics[1] || '', media3: pics[2] || ''
    };
    for (var vk in values) nr[vk] = values[vk];
    piPosValuesInto_(nr, jo);
    var noReq = piNoRequestValue_(jo, nr.servicetype);
    if (noReq !== null) nr.deliverednorequest = noReq; else nr._needFormula = true;
    pending[jo] = plan.newRows.length;
    plan.newRows.push(nr);
    msg.uids.push(uid);
    msg.lines.push(label + ' (new row)');
    plan.results.push({ uid: r.uid, row: 0, deliveryUid: uid, newIdx: plan.newRows.length - 1 });
  });
  plan.last = last;
  return plan;
}

/** Text that Sheets keeps as text: digits get a leading apostrophe. */
function piSbText_(v) {
  v = v == null ? '' : v;
  return (typeof v === 'string' && /^[0-9.eE+\-]+$/.test(v)) ? "'" + v : v;
}

/** Same format as the old row ids ("UID-<time>-<n>", the Undo tool reads the time), but derived from the save so a retry gives the same id. */
function piSbUid_(r) {
  var h = 0, s = String(r.uid);
  for (var i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) % 10000;
  return 'UID-' + new Date(r.created_at).toISOString().replace(/[:.]/g, '-') + '-' + h;
}

/** The only place that writes: new rows in ONE setValues, other cells in ONE Sheets API call, then one flush. */
function piSbWrite_(plan) {
  var d = plan.d, sh = d.sheet, norm = d.norm;
  var refIdx = norm.indexOf('gcashinfo');
  var n = plan.newRows.length;
  if (n) {
    var dest = plan.last + 1;
    var need = dest + n - 1 - sh.getMaxRows();
    if (need > 0) sh.insertRowsAfter(sh.getMaxRows(), need);
    var data = plan.newRows.map(function (nr) {
      return d.headers.map(function (h, i) {
        var v = nr[norm[i]] !== undefined ? nr[norm[i]] : '';
        return i === refIdx ? piSbText_(v) : v;
      });
    });
    sh.getRange(dest, 1, n, d.headers.length).setValues(data);
    plan.results.forEach(function (x) { if (x.newIdx !== undefined) x.row = dest + x.newIdx; });
    ['createddate', 'posamount'].forEach(function (name) {
      var ci = norm.indexOf(name);
      if (ci > -1 && dest > 2) { try { sh.getRange(dest - 1, ci + 1).copyTo(sh.getRange(dest, ci + 1, n, 1), SpreadsheetApp.CopyPasteType.PASTE_FORMAT, false); } catch (ef) { /* keep default format */ } }
    });
    var dnr = norm.indexOf('deliverednorequest');
    plan.newRows.forEach(function (nr, i) {
      if (nr._needFormula && dnr > -1) sh.getRange(dest + i, dnr + 1).setFormula('=IF(K' + (dest + i) + '="Delivery",IF(COUNTIFS(PickupReq!N:N,A' + (dest + i) + ')=0,"no request",""),"")');
    });
  }
  if (plan.cells.length) {
    var id = PropertiesService.getScriptProperties().getProperty('key');
    var q = "'" + PI_TAB_DELIVERY.replace(/'/g, "''") + "'!";
    var body = { valueInputOption: 'USER_ENTERED', data: plan.cells.map(function (c) { return { range: q + piColLetter_(c.ci + 1) + c.row, values: [[c.v]] }; }) };
    Sheets.Spreadsheets.Values.batchUpdate(body, id);
  }
  SpreadsheetApp.flush();
  // attach rows of new rows have no sheet row of their own
}

/** Chat lines + DeliveryUID, like piRunQueuedSaves does after its write. */
function piSbFinishChats_(plan, runStart) {
  var all = piReadAll_(PI_TAB_MSGS, PI_MSG_HEADERS);
  var secs = Math.round((Date.now() - runStart) / 1000);
  var tm = '\n(Delivery tab write for ' + plan.results.length + ' save(s) took ' + secs + ' s' + Object.keys(PI_TIMES).map(function (k) { return ', ' + k + ' ' + Math.round(PI_TIMES[k] / 1000) + ' s'; }).join('') + ')';
  Object.keys(plan.msgs).forEach(function (id) {
    var msg = plan.msgs[id];
    var m = all.rows.filter(function (r) { return String(r.MsgID) === String(id); })[0];
    if (!m || String(m.Status) !== 'Saved') return;
    piUpdateCells_(all.sheet, PI_MSG_HEADERS, m._row, { DeliveryUID: msg.uids.filter(String).join(',') || 'sb' });
    var text = 'Delivery tab updated.\n' + msg.lines.join('\n');
    try {                                                    // JOs chosen in the Associate window (same lines as piSave_)
      var assoc = piParseJos_(m.ExtraJOs).filter(function (x) { return piParseJos_(m.JOs).indexOf(x) < 0 && piIsJo_(x); });
      if (assoc.length) {
        var paid = piPortalPaidSet_();
        var okA = assoc.filter(function (x) { return !paid[String(x).toLowerCase()]; });
        assoc.filter(function (x) { return okA.indexOf(x) < 0; }).forEach(function (x) { msg.problems.push('JO ' + x + ': already paid in the Payments Portal, not associated'); });
        if (okA.length) text += '\nAssociated JOs (' + okA.length + '): ' + okA.join(', ') + ' \u00b7 for the shop app';
      }
    } catch (ea) { Logger.log('assoc ' + ea); }
    if (msg.problems.length) text += '\n\n\u26a0 Could not attach: ' + msg.problems.join('; ');
    piAppendMsg_({ MsgID: piNewId_('S'), ChatID: m.ChatID, Time: piNowIso_(), Sender: 'System', Kind: 'system', Text: text + tm, JOs: m.JOs, Status: 'Saved' });
  });
}

// ------------------------------------------------------------------
//  Undo a Confirm that is still waiting for the sheet (admin testing tool). Returns a result object, or null when nothing is waiting.
// ------------------------------------------------------------------
function piSbUndoWaiting_(m) {
  if (!piSbEnabled_()) return null;
  var r = piSbCall_('get', PI_SB_TABLE + '?select=uid,status&msg_id=eq.' + piSbEnc_(String(m.MsgID)) + '&status=in.(waiting,copying)');
  if (!r.data || !r.data.length) return null;
  if (r.data.some(function (x) { return x.status === 'copying'; })) return { result: 'error', error: 'The Delivery row is being written right now. Wait for the "Delivery tab updated" line, then try again.' };
  var p = piSbPatch_('msg_id=eq.' + piSbEnc_(String(m.MsgID)) + '&status=eq.waiting', { status: 'undone' });       // atomic: only rows the timer has not claimed
  if (p.code === 200 && p.data && p.data.length === r.data.length) return { result: 'success', deleted: [] };
  return { result: 'error', error: 'The Delivery row was just picked up for writing. Wait for the "Delivery tab updated" line, then try again.' };
}

// ------------------------------------------------------------------
//  Setup (run once in the editor after typing SUPABASE_URL and SUPABASE_SERVICE_KEY in Project Settings > Script Properties)
// ------------------------------------------------------------------
function piSbSetup() {
  if (!piSbEnabled_()) throw new Error('Add the Script Properties SUPABASE_URL and SUPABASE_SERVICE_KEY first (Project Settings > Script Properties).');
  var r = piSbCall_('get', PI_SB_TABLE + '?select=uid&limit=1');
  if (r.code !== 200) throw new Error('Supabase answered ' + r.code + ': ' + r.text);
  ScriptApp.getProjectTriggers().forEach(function (t) { if (t.getHandlerFunction() === 'piSbCopyToSheet') ScriptApp.deleteTrigger(t); });
  ScriptApp.newTrigger('piSbCopyToSheet').timeBased().everyMinutes(1).create();
  Logger.log('Supabase saves are ON. The timer checks every minute and copies about every 2 minutes. Switch off: set Script Property pi_sb_off = 1.');
}
