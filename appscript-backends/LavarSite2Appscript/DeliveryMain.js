// ------------------------------------------------------------------
//  ONE DIRECTION: save to Supabase public.deliveries first, a timer writes the Delivery tab. Nothing reads the tab to write Supabase.
//  Everything here is dormant until Script Property  dm_on = 1  (with SUPABASE_URL and SUPABASE_SERVICE_KEY). With dm_on off, the code
//  paths of PR #93/#94 are unchanged. Back out: let the marked rows finish (dmStatus() shows 0 pending), then set dm_on to 0.
//
//  Saves:  Confirm / admin review / shop app payment -> piSave_ -> dmSaveUpload_ -> RPC delivery_apply_ops (checks the ref and saves in one transaction)
//          delivery.html form                         -> dmSaveFormRow_ -> RPC delivery_save_record
//          Undo of a Confirm                          -> dmUndo_ -> RPC delivery_undo
//  Copy to the tab: dmTimer (trigger every minute, gated to about every 2 minutes) -> dmPushToSheet_ -> RPC delivery_mark_synced
//  Supabase down: a Confirm waits in Script Property dm_retry (the upload shows "Saving") and is retried; it never goes to the tab first.
//  Run dmSetup() once to install the timer. dmStatus() shows what is waiting.
// ------------------------------------------------------------------
var DM_FAST_MS = 100000;     // timer gate: about every 2 minutes
var DM_BATCH = 300;          // marked rows copied to the tab per run

function dmOn_() {
  var P = PropertiesService.getScriptProperties();
  return P.getProperty('dm_on') === '1' && !!(P.getProperty('SUPABASE_URL') && P.getProperty('SUPABASE_SERVICE_KEY'));
}

/** RPC call. Returns { code, data, text }. Throws only for a network failure. */
function dmRpc_(fn, args) { return piSbCall_('post', 'rpc/' + fn, args, null); }

/** Reads columns of deliveries (all rows that are not marked for deletion), paged. Throws when Supabase cannot be read. */
function dmRead_(select, filter, order, limit) {
  var out = [], off = 0, page = 1000;
  while (true) {
    var lim = limit ? Math.min(page, limit - out.length) : page;
    var r = piSbCall_('get', 'deliveries?select=' + select + '&sheet_state=neq.pending_delete' + (filter ? '&' + filter : '') + '&order=' + (order || 'id.asc') + '&limit=' + lim + '&offset=' + off);
    if (r.code !== 200 || !Array.isArray(r.data)) throw new Error('Supabase could not be read (HTTP ' + r.code + '). Nothing was saved.');
    out = out.concat(r.data);
    if (r.data.length < lim || (limit && out.length >= limit)) break;
    off += lim;
  }
  return out;
}

function dmFlag_() { try { PropertiesService.getScriptProperties().setProperty('dm_pending', '1'); } catch (e) { /* the next timer run finds the rows anyway after its 10-minute sweep */ } }
function dmFmtTs_(iso) { return iso ? Utilities.formatDate(new Date(iso), 'Asia/Manila', 'M/d/yyyy H:mm:ss') : ''; }

// ------------------------------------------------------------------
//  Saves
// ------------------------------------------------------------------
/** piSbBuildOps_ output -> the operations for delivery_apply_ops (values come from the upload and the POS lookup, never from the tab). */
function dmOps_(b, m, who, viaReview) {
  var created = new Date().toISOString();
  var flags = JSON.parse(m.Flags || '[]');
  return b.ops.map(function (op, i) {
    var v = op.vals || {}, pay = v.pay || {};
    if (op.kind === 'attach') return { seq: i, kind: 'attach', jo: String(op.jo), pay: { ref: String(pay.ref || '') } };
    var customer = String(v.customer || '');
    if (v.lookupCustomer) { try { var bi = piJoBasic_(String(op.jo)); if (bi) customer = bi.customer; } catch (e) { /* keep */ } }
    var pos = {};
    piPosValuesInto_(pos, op.jo);
    var svc = v.svc || 'Delivery';
    var nr = piNoRequestValue_(op.jo, svc);
    return {
      seq: i, kind: 'pay', jo: String(op.jo), jos: b.jos, uid: piSbUid_({ uid: String(m.MsgID) + ':' + i, created_at: created }), ts: created,
      customer: customer, svc: svc, tool: PI_TOOL_NAME,
      addText: ['Payment upload by ' + who + ' (Payment Inbox)', v.note ? 'Note: ' + v.note : '', viaReview ? 'approved by review' : ''].filter(String).join('. '),
      pay: { paymentType: pay.paymentType, ref: pay.ref, amount: pay.amount === '' || pay.amount == null ? null : pay.amount, noPay: !!pay.noPay,
        transactionDate: pay.transactionDate || '', transactionDateIso: dsTs_(pay.transactionDate || '') },
      flags: { am: piFlagText_(v.flags || flags, 'AmountMismatch'), da: piFlagText_(v.flags || flags, 'DateBeforeJO'), or: piFlagText_(v.flags || flags, 'OldReceipt') },
      pictures: v.pictureUrls || [],
      pos: { created: dsTs_(pos.createddate), amount: pos.posamount === undefined || pos.posamount === '' ? null : pos.posamount, name: pos.posname || '' },
      noreq: nr === null ? '' : nr
    };
  });
}

/** Same job as piSave_ (and the same return shape), but the row goes to Supabase. { ok, uid, text } | { ok:false, review, text } | { ok:false, retry:true, text } */
function dmSaveUpload_(sh, m, who, viaReview) {
  var payments = JSON.parse(m.Payments || '[]');
  if (!payments.length) return { ok: false, text: 'Nothing to save.' };
  var jos = piParseJos_(m.JOs);
  var b = piSbBuildOps_(sh, m, who);
  var ops = dmOps_(b, m, who, viaReview);
  var r;
  try { r = dmRpc_('delivery_apply_ops', { p_msg: String(m.MsgID), p_who: who, p_ops: ops }); }
  catch (e) { return { ok: false, retry: true, text: 'Supabase did not answer.' }; }
  if (r.code !== 200 || !r.data) return { ok: false, retry: true, text: 'Supabase answered ' + r.code + '.' };
  var d = r.data;
  if (d.ok === false && d.dup) return { ok: false, review: true, text: 'Ref ' + (payments[0].ref) + ' was just used on JO ' + d.dup.jor + '. Upload not allowed. Nothing was saved.' };
  dmFlag_();
  var lines = [], problems = (d.problems || []).slice(), uids = [];
  var primary = jos[0];
  (d.results || []).forEach(function (x) {
    var op = ops.filter(function (o) { return o.seq === x.seq; })[0] || {};
    if (x.uid && uids.indexOf(x.uid) < 0 && op.kind !== 'attach') uids.push(x.uid);
    var mode = x.mode === 'new' ? 'new row' : (x.mode === 'updated' ? 'updated row' : 'already saved');
    if (op.kind === 'attach') { lines.push('JO ' + x.jo + ' \u00b7 ref ' + payments[0].ref + ' attached'); return; }
    if (op.pay && op.pay.noPay) lines.push('JO ' + x.jo + ' \u00b7 ' + piPayLabel_(op.pay.paymentType) + ' (' + mode + ')');
    else lines.push('JO ' + x.jo + ' \u00b7 ' + (op.pay ? op.pay.ref : '') + ' \u00b7 ' + piPeso_(op.pay ? op.pay.amount : '') + ' (' + mode + ')');
  });
  // JOs chosen in the Associate window: not written to the Delivery tab (the shop app reads them), same as piSave_
  try {
    var assoc = piParseJos_(m.ExtraJOs).filter(function (x) { return jos.indexOf(x) < 0 && piIsJo_(x); });
    if (assoc.length) {
      var paid = piPortalPaidSet_();
      var okA = assoc.filter(function (x) { return !paid[String(x).toLowerCase()]; });
      assoc.filter(function (x) { return okA.indexOf(x) < 0; }).forEach(function (x) { problems.push('JO ' + x + ': already paid in the Payments Portal, not associated'); });
      if (okA.length) lines.push('Associated JOs (' + okA.length + '): ' + okA.join(', ') + ' \u00b7 ref ' + payments[0].ref + ' \u00b7 for the shop app');
    }
  } catch (ea) { Logger.log('dm assoc ' + ea); }
  return { ok: true, uid: uids.join(','), text: 'Saved.\n' + lines.join('\n') + (problems.length ? '\n\n\u26a0 Could not attach: ' + problems.join('; ') : '') };
}

/** A Confirm that Supabase could not take: wait in Script Property dm_retry; the upload shows "Saving" until Supabase has it. */
function dmQueueRetry_(m, who) {
  var P = PropertiesService.getScriptProperties();
  var q = []; try { q = JSON.parse(P.getProperty('dm_retry') || '[]'); } catch (e) { q = []; }
  if (!q.some(function (x) { return x.id === String(m.MsgID); })) q.push({ id: String(m.MsgID), who: who, at: Date.now() });
  P.setProperty('dm_retry', JSON.stringify(q));
  try { CacheService.getScriptCache().put('pi_saving_' + m.MsgID, '1', 21600); } catch (e2) { /* keeps the 10-minute reset away */ }
  dmFlag_();
}

function dmRetryRun_() {
  var P = PropertiesService.getScriptProperties();
  var q = []; try { q = JSON.parse(P.getProperty('dm_retry') || '[]'); } catch (e) { q = []; }
  if (!q.length) return;
  var lock = LockService.getScriptLock();
  try { lock.waitLock(30000); } catch (e1) { dmFlag_(); return; }
  PI_LOCK_HELD = true;
  try {
    var rows = piReadAll_(PI_TAB_MSGS, PI_MSG_HEADERS), keep = [];
    q.forEach(function (it) {
      var m = rows.rows.filter(function (r) { return String(r.MsgID) === it.id; })[0];
      if (!m || String(m.Status) !== 'Saving') return;                 // undone, deleted or reset: nothing to do
      var r = dmSaveUpload_(rows.sheet, m, it.who, false);
      if (r.ok) {
        try { CacheService.getScriptCache().remove('pi_saving_' + it.id); } catch (e3) { /* ignore */ }
        piFinish_(rows.sheet, m, 'Saved', r.text + '\nConfirmed by ' + it.who + '.\nSaved in the database. The Delivery tab copy follows within about 2 minutes.', { ConfirmedBy: it.who, ConfirmedAt: piNowIso_(), DeliveryUID: r.uid });
      } else if (r.retry) {
        if (Date.now() - it.at > 30 * 60000 && !it.warned) {
          it.warned = true;
          try { MailApp.sendEmail(Session.getEffectiveUser().getEmail(), 'Lavar: a Delivery Chat save is waiting for Supabase', 'Upload ' + it.id + ' by ' + it.who + ' has waited more than 30 minutes because Supabase does not answer. It shows "Saving" in the chat and is retried every 2 minutes.'); } catch (e4) { /* ignore */ }
        }
        keep.push(it);
      } else {
        try { CacheService.getScriptCache().remove('pi_saving_' + it.id); } catch (e5) { /* ignore */ }
        piFinish_(rows.sheet, m, 'Rejected', r.text, {});
      }
    });
    P.setProperty('dm_retry', JSON.stringify(keep));
    if (keep.length) dmFlag_();
  } finally { PI_LOCK_HELD = false; lock.releaseLock(); }
}

/** Undo of a Confirm (admin testing tool). Returns a result object like piSbUndoWaiting_. */
function dmUndo_(m) {
  var r;
  try { r = dmRpc_('delivery_undo', { p_msg: String(m.MsgID) }); } catch (e) { return { result: 'error', error: 'Supabase did not answer. Nothing was changed.' }; }
  if (r.code !== 200 || !r.data) return { result: 'error', error: 'Supabase answered ' + r.code + '. Nothing was changed.' };
  if (!r.data.deleted && !r.data.marked) return { result: 'error', error: 'This upload has no new Delivery row to undo. Undo it by hand if it filled an older row.' };
  dmFlag_();
  return { result: 'success', deleted: [r.data.deleted + r.data.marked] };
}

/** delivery.html form save (new row or update): one whole-row save. rowData is in the order of headers. Throws when Supabase does not take it. */
function dmSaveFormRow_(rowData, headers) {
  var rec = dsMapRow_(rowData, { norm: headers.map(dsNorm_), raw: headers });
  if (!rec || !rec.unique_id) throw new Error('This row has no JOR or no unique id. Nothing was saved.');
  var r = dmRpc_('delivery_save_record', { p_rec: rec, p_who: rec.delivery_staff || '' });
  if (r.code !== 200 || !r.data) throw new Error('Supabase could not save this delivery (HTTP ' + r.code + '). Nothing was saved. Please try again.');
  dmFlag_();
  return r.data;
}

// ------------------------------------------------------------------
//  Reads (switched on with the saves). A failed read throws: it must never count as "no duplicate".
// ------------------------------------------------------------------
/** Another JO that already holds this ref, or null. Replaces the sheet scans of piDupCheck_ and piDupCheckFast_. */
function dmDupCheck_(ref, ownJos) {
  if (!ref || ref === '000000' || /^noref/i.test(String(ref).trim())) return null;
  var own = (ownJos || []).map(function (x) { return String(x).replace(/^#/, '').trim().toLowerCase(); });
  var r = dmRpc_('delivery_ref_owner', { p_ref: String(ref), p_own: own });
  if (r.code !== 200) throw new Error('Supabase could not be read (HTTP ' + r.code + '), so the duplicate check could not run. Nothing was saved.');
  return r.data ? { jor: r.data, customer: '' } : null;
}

function dmDeliveryInfo_(jo) {
  var out = { exists: false, staff: '', when: '', ref: '' };
  var rows = dmRead_('delivery_staff,submitted_at,gcash_info,payment_type', 'jo_number=eq.' + piSbEnc_(String(jo).trim()), 'id.asc', 1);
  if (rows.length) {
    out.exists = true; out.staff = String(rows[0].delivery_staff || ''); out.when = dmFmtTs_(rows[0].submitted_at);
    out.ref = String(rows[0].gcash_info || '').trim(); out.paymentType = String(rows[0].payment_type || '');
  }
  return out;
}
function dmExistingRef_(jo) {
  var rows = dmRead_('gcash_info', 'jo_number=eq.' + piSbEnc_(String(jo).trim()), 'id.asc', 1);
  return rows.length ? String(rows[0].gcash_info || '').trim() : '';
}
function dmRefMap_() {
  var map = {};
  dmRead_('jo_number,gcash_info').forEach(function (r) {
    var jo = String(r.jo_number || '').trim(), ref = String(r.gcash_info || '').trim();
    if (jo && ref && !/^NOREF/i.test(ref)) map[jo] = ref;
  });
  return map;
}
function dmRefToJo_() {
  var map = {};
  dmRead_('jo_number,gcash_info').forEach(function (r) {
    var jo = String(r.jo_number || '').trim(), ref = String(r.gcash_info || '').trim();
    if (jo && ref && !/^NOREF/i.test(ref)) { var k = piRefKey_(ref); if (!map[k]) map[k] = jo; }
  });
  return map;
}
function dmPicSet_() {
  var set = {};
  dmRead_('jo_number,media1,media2,media3').forEach(function (r) {
    var jo = String(r.jo_number || '').trim();
    if (jo && (String(r.media1 || '').trim() || String(r.media2 || '').trim() || String(r.media3 || '').trim())) set[jo] = true;
  });
  return set;
}
/** Shop app "appDeliveryFor": the JO's delivery rows. */
function dmAppDeliveryFor_(jo) {
  var rows = dmRead_('gcash_info,payment_type,gcash_trans_amount,transaction_date,media1,media2,media3,service_type,delivery_staff,extra', 'jo_number=eq.' + piSbEnc_(jo)).map(function (r) {
    var ref = String(r.gcash_info || '').trim();
    var pics = [r.media1, r.media2, r.media3].filter(function (x) { return String(x || '').trim() !== ''; });
    var date = (r.extra && r.extra.raw_transaction_date) || (r.transaction_date ? Utilities.formatDate(new Date(r.transaction_date), 'Asia/Manila', 'yyyy-MM-dd HH:mm:ss') : '');
    return { ref: ref, paymentType: String(r.payment_type || ''), amount: r.gcash_trans_amount == null ? '' : String(r.gcash_trans_amount), date: date, hasPicture: pics.length > 0,
      hasRef: !!ref && !/^NOREF/i.test(ref), validated: false, servicetype: String(r.service_type || ''), staff: String(r.delivery_staff || '') };
  });
  try {
    var idx = null;
    rows.forEach(function (r) {
      if (!r.hasRef) return;
      if (!idx) idx = piRefIndexCached_(false);
      var v = piRefVerifyOne_(idx, r.ref, Number(r.amount) || null, r.paymentType, null);
      r.verdict = v.s; r.validated = v.s === 'OK' || v.s === 'OK6';
    });
  } catch (e) { Logger.log('dmAppDeliveryFor_ verify: ' + e); }
  return { ok: true, jo: jo, rows: rows };
}
/** Master view "History": the newest 1500 Delivery rows that were not made by the chat tool. */
function dmMasterHistory_() {
  var all = dmRead_('id,jo_number,submitted_at,delivery_staff,customer_name,gcash_info,gcash_trans_amount,payment_type,service_type,comments,media1,media2,media3,tool_name', null, 'id.desc', 1500);
  var rows = [], diag = { read: all.length, noJo: 0, byTool: 0, noDate: 0 };
  all.forEach(function (r) {
    var jo = String(r.jo_number || '').trim();
    if (!jo) { diag.noJo++; return; }
    if (String(r.tool_name || '') === PI_TOOL_NAME) { diag.byTool++; return; }
    var time = r.submitted_at ? piIso_(new Date(r.submitted_at)) : '';
    if (!time) diag.noDate++;
    var amt = r.gcash_trans_amount == null ? null : Number(r.gcash_trans_amount);
    rows.push({ msgId: 'H' + r.id, time: time, timeText: dmFmtTs_(r.submitted_at), uploader: String(r.delivery_staff || ''), userType: 'staff', jos: jo,
      customer: String(r.customer_name || ''), ref: String(r.gcash_info || ''), amount: amt, paymentType: String(r.payment_type || ''),
      paymentTypeLabel: piPayLabel_(String(r.payment_type || '')), serviceType: String(r.service_type || ''), status: 'History', confirmedBy: '', note: String(r.comments || ''),
      pictures: [r.media1, r.media2, r.media3].filter(function (u) { return /^https?:\/\//.test(String(u || '')); }), hist: true });
  });
  diag.shown = rows.length;
  return { result: 'success', rows: rows, total: all.length, shown: all.length, diag: diag };
}

// ------------------------------------------------------------------
//  The timer: marked rows -> Delivery tab
// ------------------------------------------------------------------
var DM_FIELD_OF_NORM_ = null;
/** header norm -> deliveries column, from the same table the mapper reads. */
function dmFieldOfNorm_() {
  if (DM_FIELD_OF_NORM_) return DM_FIELD_OF_NORM_;
  var m = {};
  for (var f in DS_HEADERS) DS_HEADERS[f].forEach(function (n) { if (!(n in m)) m[n] = (f === 'jor' ? 'jo_number' : f); });
  DM_FIELD_OF_NORM_ = m;
  return m;
}

/** The value a deliveries column holds, as the tab shows it. */
function dmCell_(rec, field) {
  var v = rec[field];
  if (field === 'submitted_at' || field === 'created_date') return v ? new Date(v) : '';
  if (field === 'transaction_date') {
    if (rec.extra && rec.extra.raw_transaction_date) return String(rec.extra.raw_transaction_date);
    return v ? Utilities.formatDate(new Date(v), 'Asia/Manila', 'yyyy-MM-dd HH:mm:ss') : '';
  }
  if (field === 'gcash_trans_amount' || field === 'pos_amount') return v === null || v === undefined ? '' : Number(v);
  if (field === 'gcash_info') return v === null || v === undefined ? '' : piSbText_(String(v));
  return v === null || v === undefined ? '' : String(v);
}

/**
 * Writes the given records to the Delivery tab by UniqueID, in one batch: new rows appended, changed cells updated, rows deleted.
 * items: [{ rec, state: 'pending_new' | 'pending_update' | 'pending_delete', dirty: [column names] | null }]. Returns the unique ids written.
 * Used by the timer and by the nightly tab repair. Never touches Supabase.
 */
function dmWriteSheet_(items) {
  var d = piDeliverySheet_(), sh = d.sheet, norm = d.norm, fmap = dmFieldOfNorm_();
  var uidIdx = norm.indexOf('uniqueid'); if (uidIdx < 0) throw new Error('The Delivery tab has no UniqueID column.');
  var last = sh.getLastRow();
  var rowOf = {};
  if (last >= 2) sh.getRange(2, uidIdx + 1, last - 1, 1).getValues().forEach(function (r, i) { var k = String(r[0]).trim(); if (k) rowOf[k] = i + 2; });
  var colOfField = {};
  norm.forEach(function (n, i) { var f = fmap[n]; if (f && !(f in colOfField)) colOfField[f] = i; });
  var newRows = [], cells = [], del = [], written = [];
  items.forEach(function (it) {
    var rec = it.rec, uid = rec.unique_id, row = rowOf[uid];
    if (it.state === 'pending_delete') { if (row) del.push(row); written.push(uid); return; }
    if (!row) {                                                  // not in the tab yet (or an update of a row the tab lost): append the whole row
      newRows.push(d.headers.map(function (h, i) { var f = fmap[norm[i]]; return f ? dmCell_(rec, f) : ''; }));
      written.push(uid); return;
    }
    var fields = it.dirty && it.dirty.length ? it.dirty : Object.keys(colOfField);
    fields.forEach(function (f) {
      if (!(f in colOfField)) return;
      var cv = dmCell_(rec, f);
      if (cv instanceof Date) cv = Utilities.formatDate(cv, 'Asia/Manila', 'yyyy-MM-dd HH:mm:ss');     // the Sheets API takes text, not a Date object
      cells.push({ range: "'" + PI_TAB_DELIVERY.replace(/'/g, "''") + "'!" + piColLetter_(colOfField[f] + 1) + row, values: [[cv]] });
    });
    written.push(uid);
  });
  if (newRows.length) {
    var dest = sh.getLastRow() + 1, need = dest + newRows.length - 1 - sh.getMaxRows();
    if (need > 0) sh.insertRowsAfter(sh.getMaxRows(), need);
    sh.getRange(dest, 1, newRows.length, d.headers.length).setValues(newRows);
    ['createddate', 'posamount'].forEach(function (name) {       // keep the date / number format of the row above
      var ci = norm.indexOf(name);
      if (ci > -1 && dest > 2) { try { sh.getRange(dest - 1, ci + 1).copyTo(sh.getRange(dest, ci + 1, newRows.length, 1), SpreadsheetApp.CopyPasteType.PASTE_FORMAT, false); } catch (ef) { /* default format */ } }
    });
  }
  if (cells.length) Sheets.Spreadsheets.Values.batchUpdate({ valueInputOption: 'USER_ENTERED', data: cells }, PropertiesService.getScriptProperties().getProperty('key'));
  del.sort(function (a, b) { return b - a; }).forEach(function (r) { sh.deleteRow(r); });
  SpreadsheetApp.flush();
  return written;
}

function dmPushToSheet_() {
  var rows = piSbCall_('get', 'deliveries?select=*&sheet_state=neq.synced&order=id.asc&limit=' + DM_BATCH);
  if (rows.code !== 200 || !Array.isArray(rows.data)) throw new Error('read pending ' + rows.code + ' ' + String(rows.text).slice(0, 200));
  if (!rows.data.length) return 0;
  var items = rows.data.map(function (r) { return { rec: r, state: r.sheet_state, dirty: r.sheet_dirty }; });
  try { dmWriteSheet_(items); }
  catch (e) {
    piSbCall_('patch', 'deliveries?unique_id=in.(' + rows.data.map(function (r) { return encodeURIComponent('"' + String(r.unique_id).replace(/"/g, '') + '"'); }).join(',') + ')', { sheet_error: String(e && e.message ? e.message : e).slice(0, 300) }, 'return=minimal');
    throw e;
  }
  var m = dmRpc_('delivery_mark_synced', { p_items: rows.data.map(function (r) { return { uid: r.unique_id, rev: r.rev }; }) });
  if (m.code !== 200) throw new Error('mark synced ' + m.code + ' ' + String(m.text).slice(0, 200));
  if (rows.data.length >= DM_BATCH) dmFlag_();
  return rows.data.length;
}

/** Trigger handler (every minute; it gates itself to about every 2 minutes, every 10 minutes after the daily budget). */
function dmTimer() {
  if (!dmOn_()) return;
  var P = PropertiesService.getScriptProperties();
  if (P.getProperty('dm_pending') !== '1') {
    var sweep = parseInt(P.getProperty('dm_sweep'), 10) || 0;                  // once an hour, look anyway (a lost flag must not strand a row)
    if (Date.now() - sweep < 3600000) return;
    P.setProperty('dm_sweep', String(Date.now()));
  }
  var t0 = Date.now();
  if (t0 - (parseInt(P.getProperty('dm_last'), 10) || 0) < (piSbSlow_(P) ? PI_SB_SLOW_MS : DM_FAST_MS)) return;
  var lock = LockService.getUserLock();
  try { lock.waitLock(5000); } catch (e) { return; }
  try {
    P.setProperty('dm_last', String(t0));
    P.setProperty('dm_pending', '');
    try { dmRetryRun_(); } catch (er) { Logger.log('dmRetryRun_ ' + er); dmFlag_(); }
    try { var n = dmPushToSheet_(); dsStat_('dmPush', (Date.now() - t0) / 1000, n); }
    catch (ep) { Logger.log('dmPushToSheet_ ' + ep); dmFlag_(); }
  } finally {
    piSbAddSecs_(P, (Date.now() - t0) / 1000);
    lock.releaseLock();
  }
}

/** Installs the timer. Run once. */
function dmSetup() {
  if (!(PropertiesService.getScriptProperties().getProperty('SUPABASE_URL') && PropertiesService.getScriptProperties().getProperty('SUPABASE_SERVICE_KEY'))) throw new Error('Add SUPABASE_URL and SUPABASE_SERVICE_KEY in Script Properties first.');
  ScriptApp.getProjectTriggers().forEach(function (t) { if (t.getHandlerFunction() === 'dmTimer') ScriptApp.deleteTrigger(t); });
  ScriptApp.newTrigger('dmTimer').timeBased().everyMinutes(1).create();
  Logger.log('The timer dmTimer is installed. It does nothing until Script Property dm_on = 1.');
}

/** What is waiting: rows marked for the tab, saves waiting for Supabase, and the old queue. */
function dmStatus() {
  var P = PropertiesService.getScriptProperties();
  var out = { dm_on: P.getProperty('dm_on') === '1' };
  var r = piSbCall_('get', 'deliveries?select=sheet_state,id&sheet_state=neq.synced&limit=1000');
  out.pending = r.code === 200 ? r.data.length : 'read failed ' + r.code;
  out.pendingByState = {}; if (r.code === 200) r.data.forEach(function (x) { out.pendingByState[x.sheet_state] = (out.pendingByState[x.sheet_state] || 0) + 1; });
  out.waitingForSupabase = JSON.parse(P.getProperty('dm_retry') || '[]').length;
  var q = piSbCall_('get', 'delivery_chat_saves?select=uid&status=in.(waiting,copying)');
  out.oldQueueWaiting = q.code === 200 ? q.data.length : 'read failed ' + q.code;
  Logger.log(JSON.stringify(out));
  return out;
}

// ------------------------------------------------------------------
//  Admin "Edit delivery" (Delivery Chat), Rescan and Reconcile. Each change is one Supabase call (delivery_patch / delivery_associate);
//  who, when and the old values are kept in public.delivery_edits; the timer then copies only the changed cells to the tab.
// ------------------------------------------------------------------
var DM_EDIT_FIELDS = ['jo_number', 'delivery_staff', 'customer_name', 'service_type', 'payment_type', 'gcash_info', 'gcash_trans_name', 'gcash_trans_amount',
  'transaction_date', 'comments', 'admin_comments', 'resolution_notes', 'amount_mismatch_flag', 'date_anomaly_flag', 'old_receipt_flag', 'delivered_no_request'];

/** Admin search: p.q = JO number, ref or customer text. Returns up to 15 rows with the editable fields. */
function dmEditFind_(p, sess) {
  if (!sess || sess.userType !== 'admin') return { result: 'error', error: 'Admins only.' };
  if (!dmOn_()) return { result: 'error', error: 'Editing deliveries here starts when Supabase becomes the main record. Until then edit the Delivery tab.' };
  var q = String(p.q || '').replace(/[^\w #.\-]/g, '').trim();
  if (q.length < 3) return { result: 'error', error: 'Type at least 3 letters or digits.' };
  var like = '*' + encodeURIComponent(q) + '*';
  var r = piSbCall_('get', 'deliveries?select=unique_id,' + DM_EDIT_FIELDS.join(',') + ',created_date,sheet_state&sheet_state=neq.pending_delete&or=(jo_number.ilike.' + like + ',gcash_info.ilike.' + like + ',customer_name.ilike.' + like + ')&order=id.desc&limit=15');
  if (r.code !== 200 || !Array.isArray(r.data)) return { result: 'error', error: 'Supabase could not be read (HTTP ' + r.code + ').' };
  return { result: 'success', rows: r.data };
}

/** Admin save: p.uid, p.changes = JSON {field: value}. Refuses a gcash_info already used by a different JO. */
function dmEditSave_(p, sess) {
  if (!sess || sess.userType !== 'admin') return { result: 'error', error: 'Admins only.' };
  if (!dmOn_()) return { result: 'error', error: 'Editing deliveries here starts when Supabase becomes the main record.' };
  var ch; try { ch = JSON.parse(String(p.changes || '{}')); } catch (e) { return { result: 'error', error: 'Bad request.' }; }
  var patch = {};
  Object.keys(ch).forEach(function (k) {
    if (DM_EDIT_FIELDS.indexOf(k) < 0) return;
    var v = ch[k];
    if (k === 'gcash_trans_amount') { v = String(v).replace(/[^0-9.\-]/g, ''); v = v === '' ? null : Number(v); }
    else if (k === 'transaction_date') { v = String(v || '').trim() === '' ? null : String(v).trim(); }
    else if (/_flag$|^delivered_no_request$/.test(k)) { v = (v === true || v === 'true' || v === '1' || String(v).toLowerCase() === 'yes'); }
    else v = String(v == null ? '' : v);
    patch[k] = v;
  });
  if (!Object.keys(patch).length) return { result: 'error', error: 'Nothing was changed.' };
  if (patch.transaction_date) {
    var d = new Date(patch.transaction_date.replace(' ', 'T') + (/[zZ]|[+-]\d\d:?\d\d$/.test(patch.transaction_date) ? '' : '+08:00'));
    if (isNaN(d.getTime())) { patch.raw_transaction_date = patch.transaction_date; patch.transaction_date = null; }
    else patch.transaction_date = d.toISOString();
  }
  var r = dmRpc_('delivery_patch', { p_uid: String(p.uid || ''), p_patch: patch, p_who: sess.name, p_source: 'edit', p_check_ref: true });
  if (r.code !== 200 || !r.data) return { result: 'error', error: 'Supabase did not save it (HTTP ' + r.code + '). Nothing was changed.' };
  if (!r.data.ok) return { result: 'error', error: r.data.error === 'dup' ? 'That ref is already on JO ' + r.data.jor + '. Nothing was changed.' : r.data.error === 'notfound' ? 'That delivery row was not found.' : String(r.data.error) };
  dmFlag_();
  return { result: 'success', uid: r.data.uid };
}

/** Admin: the edit history of one row (who, when, old value). */
function dmEditHistory_(p, sess) {
  if (!sess || sess.userType !== 'admin') return { result: 'error', error: 'Admins only.' };
  var r = piSbCall_('get', 'delivery_edits?select=edited_at,who,source,old,new&uid=eq.' + encodeURIComponent(String(p.uid || '')) + '&order=id.desc&limit=30');
  if (r.code !== 200 || !Array.isArray(r.data)) return { result: 'error', error: 'Could not read the history.' };
  return { result: 'success', items: r.data };
}

/** Rescan (Receipt Tools menu): one row of the tab -> Supabase. row = tab row number; data = the reviewed Gemini result. Returns the message for the dialog. */
function dmRescanApply_(row, data) {
  var d = piDeliverySheet_(), norm = d.norm;
  var ui = norm.indexOf('uniqueid'); if (ui < 0) throw new Error('The Delivery tab has no UniqueID column.');
  var uid = String(d.sheet.getRange(row, ui + 1).getValue() || '').trim();
  if (!uid) throw new Error('This row has no UniqueID, so it cannot be changed. Nothing was changed.');
  var newRef = data.fullRefNo || data.shortRefNo;
  if (!newRef) throw new Error('No reference number to apply. Nothing was changed.');
  var patch = { gcash_info: String(newRef) };
  if (data.paymentType) patch.payment_type = String(data.paymentType);
  if (data.amount) patch.gcash_trans_amount = Number(String(data.amount).replace(/[^0-9.\-]/g, ''));
  if (data.transactionDate) {
    var t = new Date(String(data.transactionDate));
    if (isNaN(t.getTime())) patch.raw_transaction_date = String(data.transactionDate); else patch.transaction_date = t.toISOString();
  }
  var who = 'Rescan (' + (Session.getActiveUser().getEmail() || 'admin') + ')';
  var r = dmRpc_('delivery_patch', { p_uid: uid, p_patch: patch, p_who: who, p_source: 'rescan', p_check_ref: false });
  if (r.code !== 200 || !r.data || !r.data.ok) throw new Error('Supabase did not save it (' + (r.data && r.data.error ? r.data.error : 'HTTP ' + r.code) + '). Nothing was changed.');
  dmFlag_();
  return 'Row ' + row + ' updated with reference ' + newRef + ' (it reaches the Delivery tab within a few minutes).';
}

/**
 * Reconcile: web endpoint for the JODeliveryRequest script (its handleGcashAssociation calls this instead of writing the tab).
 * Called with action=inboxDmAssociate, ref, jo, key = Script Property DM_ASSOC_KEY (typed by Willmar in both projects, never posted).
 */
function dmAssociateWeb_(p) {
  var key = PropertiesService.getScriptProperties().getProperty('DM_ASSOC_KEY');
  if (!key || String(p.key || '') !== key) return { result: 'error', error: 'Not allowed.' };
  if (!dmOn_()) return { result: 'off' };
  var r = dmRpc_('delivery_associate', { p_ref: String(p.ref || ''), p_jo: String(p.jo || ''), p_who: 'Reconcile' });
  if (r.code !== 200 || !r.data) return { result: 'error', error: 'Supabase did not save it (HTTP ' + r.code + ').' };
  if (!r.data.ok) return { result: 'error', error: r.data.error, existing: r.data.existing || '' };
  dmFlag_();
  return { result: 'success', uid: r.data.uid };
}

// ------------------------------------------------------------------
//  Tab protection. Once Supabase is the main record only the script owner's account writes the Delivery tab (all scripts run as that account).
//  dmProtectTab(): protects the tab, removes every other editor. dmUnprotectTab(): lifts it (back-out). Both are run by hand in the editor.
// ------------------------------------------------------------------
var DM_PROTECT_DESC = 'Delivery tab: copy of Supabase (edit in Delivery Chat)';
function dmProtectTab() {
  var sh = piDeliverySheet_().sheet;
  var me = Session.getEffectiveUser();
  var pr = sh.getProtections(SpreadsheetApp.ProtectionType.SHEET).filter(function (p) { return p.getDescription() === DM_PROTECT_DESC; })[0] || sh.protect();
  pr.setDescription(DM_PROTECT_DESC);
  pr.addEditor(me);
  pr.removeEditors(pr.getEditors().filter(function (u) { return u.getEmail() !== me.getEmail(); }));
  if (pr.canDomainEdit()) pr.setDomainEdit(false);
  Logger.log('Delivery tab protected. Only ' + me.getEmail() + ' can edit it. Run dmUnprotectTab() to lift this.');
}
function dmUnprotectTab() {
  var sh = piDeliverySheet_().sheet, n = 0;
  sh.getProtections(SpreadsheetApp.ProtectionType.SHEET).forEach(function (p) { if (p.getDescription() === DM_PROTECT_DESC) { p.remove(); n++; } });
  Logger.log('Protection removed (' + n + ').');
}

// ------------------------------------------------------------------
//  ID fix, DRY RUN ONLY. Lists what would be written; writes nothing to the tab or to Supabase.
//  Rows with a JOR but no unique id, and every row of a shared id except the LAST one (the one the history copy kept) would get a new id 'FIX-<jo>-<row>'.
//  After Willmar's OK a separate apply step writes the ids to the tab and adds those rows to Supabase.
// ------------------------------------------------------------------
function dmIdFixPlan() {
  var d = piDeliverySheet_(), sh = d.sheet, norm = d.norm;
  var ui = norm.indexOf('uniqueid'), ji = norm.indexOf('jor');
  if (ui < 0 || ji < 0) throw new Error('The Delivery tab needs JOR and UniqueID columns.');
  var last = sh.getLastRow(), vals = sh.getRange(2, 1, last - 1, d.headers.length).getValues();
  var byUid = {}, plan = [];
  vals.forEach(function (r, i) {
    var row = i + 2, jo = dsJo_(r[ji]), uid = String(r[ui] === null ? '' : r[ui]).trim();
    if (!jo) return;
    if (!uid) { plan.push({ row: row, jo: jo, old: '', why: 'blank id', fresh: 'FIX-' + jo + '-' + row }); return; }
    (byUid[uid] = byUid[uid] || []).push({ row: row, jo: jo });
  });
  var keepers = {};
  Object.keys(byUid).forEach(function (u) {
    var g = byUid[u]; if (g.length < 2) return;
    keepers[u] = g[g.length - 1];
    g.slice(0, -1).forEach(function (x) { plan.push({ row: x.row, jo: x.jo, old: u, why: 'shared by ' + g.length + ' rows (keeps: row ' + g[g.length - 1].row + ')', fresh: 'FIX-' + x.jo + '-' + x.row }); });
  });
  // check the keepers against Supabase: the copied row must have the same JO as the row that keeps the id
  var bad = [];
  var ks = Object.keys(keepers);
  if (ks.length) {
    var r = piSbCall_('get', 'deliveries?select=unique_id,jo_number&unique_id=in.(' + ks.map(function (u) { return encodeURIComponent('"' + u.replace(/"/g, '') + '"'); }).join(',') + ')');
    if (r.code === 200 && Array.isArray(r.data)) {
      var sbJo = {}; r.data.forEach(function (x) { sbJo[x.unique_id] = String(x.jo_number); });
      ks.forEach(function (u) { if (sbJo[u] !== keepers[u].jo) bad.push(u + ' (tab row ' + keepers[u].row + ' JO ' + keepers[u].jo + ', Supabase JO ' + sbJo[u] + ')'); });
    } else bad.push('Supabase could not be read (' + r.code + ')');
  }
  plan.sort(function (a, b) { return a.row - b.row; });
  var lines = ['ID FIX DRY RUN (nothing written): ' + plan.length + ' rows would get a new id'];
  plan.forEach(function (p) { lines.push('  row ' + p.row + '  JO ' + p.jo + '  ' + (p.old ? 'was ' + p.old : 'no id') + '  -> ' + p.fresh + '   [' + p.why + ']'); });
  lines.push(bad.length ? 'CHECK: ' + bad.join('; ') : 'Check passed: every kept row matches the copy in Supabase.');
  lines.push('Each of these rows would also be added to Supabase (table deliveries) with its new id.');
  Logger.log(lines.join('\n'));
  return plan;
}

// ------------------------------------------------------------------
//  ID fix APPLY (run by hand, once, after Willmar's OK on the dmIdFixPlan list). Supabase first, then the tab.
//  Safe to run again: rows that already have their new id are no longer in the plan.
// ------------------------------------------------------------------
function dmIdFixApply() {
  if (PropertiesService.getScriptProperties().getProperty('dm_on') === '1') throw new Error('The switch is already on; ids are fixed before it.');
  var lock = LockService.getScriptLock(); lock.waitLock(30000);
  try {
    var plan = dmIdFixPlan();
    if (!plan.length) { Logger.log('Nothing to fix.'); return 0; }
    var d = piDeliverySheet_(), sh = d.sheet, h = dsHeader_(d), ui = d.norm.indexOf('uniqueid');
    var recs = plan.map(function (p) {
      var rec = dsMapRow_(sh.getRange(p.row, 1, 1, d.headers.length).getValues()[0], h);
      if (!rec) throw new Error('Row ' + p.row + ' could not be read.');
      rec.unique_id = p.fresh; rec.legacy_row_key = p.fresh;
      return rec;
    });
    dsUpsert_(recs);                                                              // Supabase first
    plan.forEach(function (p) { var c = sh.getRange(p.row, ui + 1); c.setNumberFormat('@'); c.setValue(p.fresh); });
    SpreadsheetApp.flush();
    Logger.log('ID fix applied: ' + plan.length + ' rows now have their own id and are in Supabase.');
    return plan.length;
  } finally { lock.releaseLock(); }
}

// ------------------------------------------------------------------
//  GO LIVE. One run: checks everything is ready, installs the timer, locks the tab, then sets dm_on = 1. Refuses (and says why) otherwise.
//  Back out: dmGoOff().
// ------------------------------------------------------------------
function dmGoLive() {
  var P = PropertiesService.getScriptProperties(), problems = [];
  if (!(P.getProperty('SUPABASE_URL') && P.getProperty('SUPABASE_SERVICE_KEY'))) problems.push('SUPABASE_URL / SUPABASE_SERVICE_KEY are not set.');
  if (!problems.length) {
    var plan = dmIdFixPlan(); if (plan.length) problems.push(plan.length + ' Delivery rows still need an id: run dmIdFixApply() first.');
    var st = dmStatus();
    if (st.pending !== 0) problems.push('Rows are still waiting between Supabase and the tab: ' + st.pending);
    if (st.waitingForSupabase) problems.push('Saves are waiting in dm_retry.');
    if (st.oldQueueWaiting !== 0) problems.push('The old save queue (delivery_chat_saves) still has rows waiting: ' + st.oldQueueWaiting);
    var c = dsCompareNow_();
    if (c && (c.missing || c.extra || c.different)) problems.push('The tab and Supabase differ (missing ' + c.missing + ', extra ' + c.extra + ', different ' + c.different + '). Nothing was switched.');
  }
  if (problems.length) { Logger.log('NOT SWITCHED ON:\n- ' + problems.join('\n- ')); return false; }
  dmSetup();
  dmProtectTab();
  P.setProperty('dm_on', '1');
  P.setProperty('dm_pending', '1');
  Logger.log('SWITCHED ON. Supabase is the main record. The Delivery tab is protected and is filled from Supabase about every 2 minutes. Back out: dmGoOff().');
  return true;
}

/** Back out. Waits for nothing to be pending, unprotects the tab, switches off. */
function dmGoOff() {
  var st = dmStatus();
  if (st.pending !== 0) { Logger.log('Wait: ' + st.pending + ' rows are still being copied to the tab. Run dmGoOff() again in a few minutes.'); return false; }
  dmUnprotectTab();
  PropertiesService.getScriptProperties().setProperty('dm_on', '0');
  Logger.log('SWITCHED OFF. Delivery Chat writes the tab directly again.');
  return true;
}

/** Compares the tab with Supabase right now (read only). Returns counts. */
function dsCompareNow_() {
  var cmp = dsCompare_(dsReadSheet_(), dsReadSb_());
  return { missing: cmp.missing.length, extra: cmp.extra.length, different: cmp.different.length };
}
