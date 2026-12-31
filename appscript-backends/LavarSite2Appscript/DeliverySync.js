// ------------------------------------------------------------------
//  Delivery tab -> Supabase public.deliveries, side by side. THE DELIVERY TAB STAYS THE MAIN RECORD.
//  Nothing reads from Supabase for this table yet, and nothing here ever writes to the sheet.
//
//  Uses the same Script Properties as SupabaseSaves.js (SUPABASE_URL, SUPABASE_SERVICE_KEY; typed by Willmar, never in files or chat).
//  Off switch for the side-by-side saves: Script Property ds_off = 1 (does not touch pi_sb_off). The nightly compare still reads and reports
//  while it is off, but repairs nothing.
//
//  Run once in the editor, in this order:
//    dsAudit()         read-only: counts rows, blank/duplicate unique ids, headers the mapping does not know
//    dsCopyHistory()   one-time copy of the history (upsert by unique_id, safe to re-run), then a sheet-vs-Supabase check
//    dsSetup()         installs the nightly compare (03:00 Manila); hand edits on the sheet are listed in its email, no edit trigger
//  Hooks (called by the save code, never throw): dsSyncRows([sheet row numbers]), dsSyncUids([unique ids]), dsDeleteUids([unique ids])
// ------------------------------------------------------------------
var DS_TABLE = 'deliveries';
var DS_LOG_TABLE = 'delivery_compare_log';
var DS_BATCH = 500;

// ---- BEGIN SHARED MAPPER (an identical copy lives in supabase/phase1/CopyToSupabase.gs; the nightly compare catches any drift)
var DS_TZ = 'Asia/Manila';
function dsNorm_(s) { return String(s).toLowerCase().replace(/[^a-z0-9]/g, ''); }
function dsPad_(n) { n = String(n); return n.length < 2 ? '0' + n : n; }
function dsTs_(v) {
  if (v instanceof Date) return isNaN(v) ? null : Utilities.formatDate(v, DS_TZ, "yyyy-MM-dd'T'HH:mm:ssXXX");
  var t = (v === null || v === undefined) ? '' : String(v).trim(); if (!t) return null;
  var m = t.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?$/);
  if (m) return m[3] + '-' + dsPad_(m[1]) + '-' + dsPad_(m[2]) + 'T' + dsPad_(m[4] || 0) + ':' + dsPad_(m[5] || 0) + ':' + dsPad_(m[6] || 0) + '+08:00';
  m = t.match(/^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?$/);
  if (m) return m[1] + '-' + m[2] + '-' + m[3] + 'T' + dsPad_(m[4] || 0) + ':' + dsPad_(m[5] || 0) + ':' + dsPad_(m[6] || 0) + '+08:00';
  return null;
}
function dsStr_(v) { if (v === null || v === undefined) return null; var t = (v instanceof Date) ? dsTs_(v) : String(v).trim(); return t === null || t === '' ? null : t; }
function dsRaw_(v) { return (v instanceof Date) ? dsTs_(v) : (v === null || v === undefined ? '' : String(v).trim()); }
function dsJo_(v) { var t = dsStr_(v); if (t === null) return null; t = t.replace(/^#/, '').replace(/\.0+$/, ''); return t === '' ? null : t; }
function dsNum_(v) {
  if (typeof v === 'number') return isFinite(v) ? v : null;
  var t = dsStr_(v); if (!t) return null;
  t = t.replace(/[\u20b1,\s]/g, ''); if (/^\(.*\)$/.test(t)) t = '-' + t.slice(1, -1);
  return /^-?\d+(\.\d+)?$/.test(t) ? Number(t) : null;
}
// header names the sheet may use for a column (normalized: lower case, letters and digits only)
var DS_HEADERS = {
  jor: ['jor'], submitted_at: ['timestamp'], unique_id: ['uniqueid'], delivery_staff: ['deliverystaff'], comments: ['comments'],
  media1: ['media'], media2: ['media2'], media3: ['media3'], admin_comments: ['admincomments'], customer_name: ['customername'],
  service_type: ['servicetype'], payment_type: ['paymenttype'], gcash_info: ['gcashinfo'], resolution_notes: ['resolutionnotes'],
  transaction_date: ['transactiondate'], gcash_trans_name: ['gcashtransname', 'gcashtransactionname', 'gcashname'],
  gcash_trans_amount: ['gcashtransamount', 'gcashtransactionamount'], amount_mismatch_flag: ['amountmismatchflag', 'amountmismatch'],
  date_anomaly_flag: ['dateanomalyflag'], old_receipt_flag: ['oldreceiptflag'], created_date: ['createddate'],
  pos_amount: ['posamount'], pos_name: ['posname'], delivered_no_request: ['deliverednorequest'], tool_name: ['toolname']
};
/** One Delivery row -> a public.deliveries record, or null when the row has no JOR. h = { norm: [...], raw: [...] } (header row). */
function dsMapRow_(r, h) {
  var x = {};
  var get = function (col) {
    var names = DS_HEADERS[col];
    for (var k = 0; k < names.length; k++) { var i = h.norm.indexOf(names[k]); if (i > -1 && i < r.length) return r[i]; }
    return '';
  };
  var jo = dsJo_(get('jor')); if (!jo) return null;
  var ts = function (col) { var v = get(col), t = dsTs_(v); if (t === null && dsStr_(v) !== null) x['raw_' + col] = dsRaw_(v); return t; };
  var num = function (col) { var v = get(col), n = dsNum_(v); if (n === null && dsStr_(v) !== null) x['raw_' + col] = dsRaw_(v); return n; };
  var uid = dsStr_(get('unique_id'));
  return {
    jo_number: jo, delivery_staff: dsStr_(get('delivery_staff')), comments: dsStr_(get('comments')), submitted_at: ts('submitted_at'), unique_id: uid,
    media1: dsStr_(get('media1')), media2: dsStr_(get('media2')), media3: dsStr_(get('media3')), admin_comments: dsStr_(get('admin_comments')),
    customer_name: dsStr_(get('customer_name')), service_type: dsStr_(get('service_type')), payment_type: dsStr_(get('payment_type')),
    gcash_info: dsStr_(get('gcash_info')), resolution_notes: dsStr_(get('resolution_notes')),
    transaction_date: ts('transaction_date'), gcash_trans_name: dsStr_(get('gcash_trans_name')), gcash_trans_amount: num('gcash_trans_amount'),
    amount_mismatch_flag: dsStr_(get('amount_mismatch_flag')), date_anomaly_flag: dsStr_(get('date_anomaly_flag')), old_receipt_flag: dsStr_(get('old_receipt_flag')),
    created_date: ts('created_date'), pos_amount: num('pos_amount'), pos_name: dsStr_(get('pos_name')),
    delivered_no_request: dsStr_(get('delivered_no_request')), tool_name: dsStr_(get('tool_name')),
    extra: x, legacy_row_key: uid
  };
}
/** Header names that the mapping above does not read (reported by dsAudit, so nothing is dropped unseen). */
function dsUnmappedHeaders_(h) {
  var known = {}; for (var c in DS_HEADERS) DS_HEADERS[c].forEach(function (n) { known[n] = 1; });
  return h.raw.filter(function (name, i) { return String(name).trim() !== '' && !known[h.norm[i]]; });
}
// ---- END SHARED MAPPER

// column -> type, for the compare ('ts' timestamps, 'num' numbers, 'txt' text, 'json' extra)
var DS_COLS = {
  jo_number: 'txt', delivery_staff: 'txt', comments: 'txt', submitted_at: 'ts', unique_id: 'txt', media1: 'txt', media2: 'txt', media3: 'txt',
  admin_comments: 'txt', customer_name: 'txt', service_type: 'txt', payment_type: 'txt', gcash_info: 'txt', resolution_notes: 'txt',
  transaction_date: 'ts', gcash_trans_name: 'txt', gcash_trans_amount: 'num', amount_mismatch_flag: 'txt', date_anomaly_flag: 'txt',
  old_receipt_flag: 'txt', created_date: 'ts', pos_amount: 'num', pos_name: 'txt', delivered_no_request: 'txt', tool_name: 'txt', extra: 'json'
};

// ------------------------------------------------------------------
//  Plumbing
// ------------------------------------------------------------------
function dsOn_() {
  var P = PropertiesService.getScriptProperties();
  // dm_on = 1 (DeliveryMain.js, one direction): nothing is ever copied from the tab to Supabase again, so every sheet->Supabase path below is inert
  return !!(P.getProperty('SUPABASE_URL') && P.getProperty('SUPABASE_SERVICE_KEY')) && P.getProperty('ds_off') !== '1' && P.getProperty('dm_on') !== '1';
}
function dsHeader_(d) { return { norm: d.norm, raw: d.headers }; }
function dsDay_() { return Utilities.formatDate(new Date(), 'Asia/Manila', 'yyyy-MM-dd'); }

/** Adds seconds to today's counters (Script Property ds_stats), so the trigger time of each part can be shown. */
function dsStat_(kind, secs, n) {
  try {
    var P = PropertiesService.getScriptProperties(), day = dsDay_(), s;
    try { s = JSON.parse(P.getProperty('ds_stats') || '{}'); } catch (e) { s = {}; }
    if (s.day !== day) s = { day: day };
    var k = s[kind] || (s[kind] = { secs: 0, runs: 0, n: 0 });
    k.secs = Math.round((k.secs + secs) * 10) / 10; k.runs++; k.n += (n || 0);
    P.setProperty('ds_stats', JSON.stringify(s));
  } catch (e) { /* the log must never break a save */ }
}

/** Upserts records (deduplicated by unique id, last one wins) in batches. Throws on an HTTP error. */
function dsUpsert_(recs) {
  var byKey = {}, order = [];
  recs.forEach(function (r) { if (!r || !r.legacy_row_key) return; if (!(r.legacy_row_key in byKey)) order.push(r.legacy_row_key); byKey[r.legacy_row_key] = r; });
  var out = order.map(function (k) { return byKey[k]; });
  for (var i = 0; i < out.length; i += DS_BATCH) {
    var res = piSbCall_('post', DS_TABLE + '?on_conflict=legacy_row_key', out.slice(i, i + DS_BATCH), 'resolution=merge-duplicates,return=minimal');
    if (res.code >= 300) throw new Error('deliveries upsert ' + res.code + ': ' + String(res.text).slice(0, 300));
  }
  return out.length;
}

// ------------------------------------------------------------------
//  Hooks for the save code. They never throw: a Supabase problem is logged and the save goes on.
// ------------------------------------------------------------------
/** Copies these Delivery rows (sheet row numbers, 1-based, header = row 1) into Supabase. */
function dsSyncRows(rowNumbers) {
  if (!dsOn_()) return 0;
  var t0 = Date.now();
  try {
    var rows = (rowNumbers || []).map(Number).filter(function (n) { return n >= 2; });
    if (!rows.length) return 0;
    var d = piDeliverySheet_(), h = dsHeader_(d), sh = d.sheet, w = d.headers.length, recs = [];
    rows.sort(function (a, b) { return a - b; });
    var uniq = rows.filter(function (n, i) { return i === 0 || n !== rows[i - 1]; });
    var lo = uniq[0], hi = uniq[uniq.length - 1];
    if (hi - lo + 1 <= 2000) {                                   // one read for the span, then pick the rows
      var block = sh.getRange(lo, 1, hi - lo + 1, w).getValues();
      uniq.forEach(function (n) { recs.push(dsMapRow_(block[n - lo], h)); });
    } else {
      uniq.forEach(function (n) { recs.push(dsMapRow_(sh.getRange(n, 1, 1, w).getValues()[0], h)); });
    }
    var n = dsUpsert_(recs.filter(function (r) { return r && r.unique_id; }));
    dsStat_('sync', (Date.now() - t0) / 1000, n);
    return n;
  } catch (e) { Logger.log('dsSyncRows ' + e); dsStat_('syncErrors', (Date.now() - t0) / 1000, 1); return 0; }
}

/** Copies the rows with these unique ids (finds them in the sheet first). */
function dsSyncUids(uids) {
  if (!dsOn_()) return 0;
  try {
    var want = {}; (uids || []).forEach(function (u) { if (u) want[String(u).trim()] = 1; });
    if (!Object.keys(want).length) return 0;
    var d = piDeliverySheet_(), ui = d.norm.indexOf('uniqueid'); if (ui < 0) return 0;
    var last = d.sheet.getLastRow(); if (last < 2) return 0;
    var col = d.sheet.getRange(2, ui + 1, last - 1, 1).getValues(), rows = [];
    for (var i = 0; i < col.length; i++) if (want[String(col[i][0]).trim()]) rows.push(i + 2);
    return dsSyncRows(rows);
  } catch (e) { Logger.log('dsSyncUids ' + e); return 0; }
}

/** The Delivery row was deleted from the sheet (Undo): delete it in Supabase too. */
function dsDeleteUids(uids) {
  if (!dsOn_()) return 0;
  try {
    var list = (uids || []).map(function (u) { return String(u).trim(); }).filter(function (u) { return /^[A-Za-z0-9_\-]+$/.test(u); });
    if (!list.length) return 0;
    var r = piSbCall_('delete', DS_TABLE + '?legacy_row_key=in.(' + list.map(function (u) { return '"' + u + '"'; }).join(',') + ')', null, 'return=minimal');
    if (r.code >= 300) Logger.log('dsDeleteUids ' + r.code + ' ' + r.text);
    return list.length;
  } catch (e) { Logger.log('dsDeleteUids ' + e); return 0; }
}

// ------------------------------------------------------------------
//  Reading both sides, audit, copy, compare
// ------------------------------------------------------------------
/** The whole Delivery tab, mapped. { rows: {uid: rec}, noJor, blankUid: [sheet rows], dupUid: {uid: [rows]}, total, h } */
function dsReadSheet_() {
  var d = piDeliverySheet_(), h = dsHeader_(d), last = d.sheet.getLastRow();
  var out = { rows: {}, noJor: 0, blankUid: [], dupUid: {}, total: Math.max(last - 1, 0), h: h, seen: {} };
  if (last < 2) return out;
  var vals = d.sheet.getRange(2, 1, last - 1, d.headers.length).getValues();
  for (var i = 0; i < vals.length; i++) {
    var rec = dsMapRow_(vals[i], h);
    if (!rec) { out.noJor++; continue; }
    if (!rec.unique_id) { out.blankUid.push(i + 2); continue; }
    if (rec.unique_id in out.seen) { (out.dupUid[rec.unique_id] = out.dupUid[rec.unique_id] || [out.seen[rec.unique_id]]).push(i + 2); }
    out.seen[rec.unique_id] = i + 2;
    out.rows[rec.unique_id] = rec;                              // for a duplicate id the last row wins
  }
  return out;
}

/** All Supabase rows (paged by offset). { rows: {uid: rec}, n } */
function dsReadSb_() {
  var cols = Object.keys(DS_COLS).concat(['legacy_row_key', 'sheet_state']).join(','), out = { rows: {}, n: 0 }, off = 0;
  while (true) {
    var r = piSbCall_('get', DS_TABLE + '?select=' + cols + '&order=id.asc&limit=1000&offset=' + off);
    if (r.code !== 200 || !Array.isArray(r.data)) throw new Error('read deliveries ' + r.code + ': ' + String(r.text).slice(0, 200));
    r.data.forEach(function (x) { out.n++; out.rows[x.legacy_row_key || x.unique_id] = x; });
    if (r.data.length < 1000) break;
    off += 1000;
  }
  return out;
}

function dsStable_(o) {
  if (o === null || o === undefined) return 'null';
  if (Array.isArray(o)) return '[' + o.map(dsStable_).join(',') + ']';
  if (typeof o === 'object') return '{' + Object.keys(o).sort().map(function (k) { return JSON.stringify(k) + ':' + dsStable_(o[k]); }).join(',') + '}';
  return JSON.stringify(o);
}
/** A value in a form that is the same on both sides. */
function dsCmpVal_(type, v) {
  if (v === null || v === undefined || v === '') return type === 'json' ? '{}' : '';
  if (type === 'ts') { var ms = Date.parse(v); return isNaN(ms) ? 'bad:' + v : String(ms); }
  if (type === 'num') return String(Math.round(Number(v) * 10000) / 10000);
  if (type === 'json') { var o = typeof v === 'string' ? JSON.parse(v) : v; return o && Object.keys(o).length ? dsStable_(o) : '{}'; }
  return String(v).trim();
}

/** Compares the sheet with Supabase. Returns the numbers, the per-column counts and sample differences, and the lists to repair. */
function dsCompare_(sheet, sb) {
  var res = { sheetRows: Object.keys(sheet.rows).length, sbRows: sb.n, missing: [], extra: [], different: [], byCol: {}, samples: [] };
  Object.keys(sheet.rows).forEach(function (uid) {
    var a = sheet.rows[uid], b = sb.rows[uid];
    if (!b) { res.missing.push(uid); return; }
    if (b.sheet_state && b.sheet_state !== 'synced') return;          // marked for the tab: the timer has not written it yet
    var bad = false;
    for (var col in DS_COLS) {
      if (dsCmpVal_(DS_COLS[col], a[col]) !== dsCmpVal_(DS_COLS[col], b[col])) {
        bad = true; res.byCol[col] = (res.byCol[col] || 0) + 1;
        if (res.samples.length < 15) res.samples.push({ uid: uid, jo: a.jo_number, col: col, sheet: String(a[col] == null ? '' : (typeof a[col] === 'object' ? JSON.stringify(a[col]) : a[col])).slice(0, 80), sb: String(b[col] == null ? '' : (typeof b[col] === 'object' ? JSON.stringify(b[col]) : b[col])).slice(0, 80) });
      }
    }
    if (bad) res.different.push(uid);
  });
  Object.keys(sb.rows).forEach(function (uid) { if (!sheet.rows[uid] && (!sb.rows[uid].sheet_state || sb.rows[uid].sheet_state === 'synced')) res.extra.push(uid); });
  return res;
}

/** Row counts per month, total amount and number of distinct refs, for the copy check. */
function dsSummary_(rowsByUid, ym) {
  var perMonth = {}, total = 0, refs = {}, n = 0;
  Object.keys(rowsByUid).forEach(function (uid) {
    var r = rowsByUid[uid]; n++;
    var m = r.submitted_at ? Utilities.formatDate(new Date(Date.parse(r.submitted_at)), 'Asia/Manila', 'yyyy-MM') : 'no date';
    perMonth[m] = (perMonth[m] || 0) + 1;
    if (typeof r.gcash_trans_amount === 'number') total += r.gcash_trans_amount;
    var ref = r.gcash_info == null ? '' : String(r.gcash_info).trim(); if (ref) refs[ref.toLowerCase()] = 1;
  });
  return { rows: n, perMonth: perMonth, total: Math.round(total * 100) / 100, refs: Object.keys(refs).length };
}

/** READ-ONLY. Run first. */
function dsAudit() {
  var s = dsReadSheet_();
  var dups = Object.keys(s.dupUid);
  var lines = [
    'Delivery tab data rows: ' + s.total,
    'Rows with no JOR (skipped): ' + s.noJor,
    'Rows with a JOR but a blank unique id (NOT copied; they need an id written in the sheet, which needs Willmar\'s OK): ' + s.blankUid.length + (s.blankUid.length ? ' e.g. rows ' + s.blankUid.slice(0, 10).join(', ') : ''),
    'Unique ids used by more than one row (only the last row is copied): ' + dups.length + dups.slice(0, 5).map(function (u) { return '\n   ' + u + ' rows ' + s.dupUid[u].join(', '); }).join(''),
    'Rows that will be copied: ' + Object.keys(s.rows).length,
    'Headers the mapping does not read: ' + (dsUnmappedHeaders_(s.h).join(', ') || 'none'),
    'Headers: ' + s.h.raw.join(' | ')
  ];
  Logger.log(lines.join('\n'));
  return lines.join('\n');
}

/** One-time copy of the history. Safe to re-run (upsert by unique id). Then checks the sheet against Supabase. */
function dsCopyHistory() {
  if (PropertiesService.getScriptProperties().getProperty('dm_on') === '1') throw new Error('dm_on is 1: Supabase is the main record. This copy would overwrite newer Supabase rows with the tab. Not run.');
  if (!dsOn_()) throw new Error('Set SUPABASE_URL and SUPABASE_SERVICE_KEY in Script Properties first (and ds_off must not be 1).');
  var t0 = Date.now(), s = dsReadSheet_();
  var recs = Object.keys(s.rows).map(function (u) { return s.rows[u]; });
  var sent = dsUpsert_(recs);
  var sb = dsReadSb_(), cmp = dsCompare_(s, sb);
  var a = dsSummary_(s.rows), b = dsSummary_(sb.rows);
  var months = Object.keys(a.perMonth).concat(Object.keys(b.perMonth)).filter(function (m, i, arr) { return arr.indexOf(m) === i; }).sort();
  var text = ['Copied ' + sent + ' rows in ' + Math.round((Date.now() - t0) / 1000) + ' s.',
    'Rows: sheet ' + a.rows + ' / Supabase ' + b.rows + ';  GCash amount total: sheet ' + a.total + ' / Supabase ' + b.total + ';  distinct refs: sheet ' + a.refs + ' / Supabase ' + b.refs,
    'Skipped: no JOR ' + s.noJor + ', blank unique id ' + s.blankUid.length + ', duplicate ids ' + Object.keys(s.dupUid).length,
    'Compare: missing ' + cmp.missing.length + ', extra ' + cmp.extra.length + ', different ' + cmp.different.length + (Object.keys(cmp.byCol).length ? ' ' + JSON.stringify(cmp.byCol) : ''),
    'Rows per month (sheet / Supabase):'].concat(months.map(function (m) { return '  ' + m + ': ' + (a.perMonth[m] || 0) + ' / ' + (b.perMonth[m] || 0) + ((a.perMonth[m] || 0) === (b.perMonth[m] || 0) ? '' : '   <-- DIFFERENT'); })).join('\n');
  Logger.log(text);
  dsStat_('copy', (Date.now() - t0) / 1000, sent);
  return text;
}

/**
 * Nightly: compare the sheet with Supabase, log the result in delivery_compare_log, and (unless ds_off) repair Supabase from the sheet.
 * Willmar gets an email only when there is a difference (or an error). A clean night means no difference BEFORE the repair.
 */
function dsNightlyCompare() {
  var P = PropertiesService.getScriptProperties();
  if (!(P.getProperty('SUPABASE_URL') && P.getProperty('SUPABASE_SERVICE_KEY'))) return;
  var t0 = Date.now(), lock = LockService.getUserLock(), locked = false;
  try { lock.waitLock(60000); locked = true; } catch (e) { /* compare anyway */ }
  try {
    var s = dsReadSheet_(), sb = dsReadSb_();
    var cmp = dsCompare_(s, sb);
    var clean = !cmp.missing.length && !cmp.extra.length && !cmp.different.length;
    var repaired = false, repairNote = '', dm = dmOn_();
    if (!clean && dm) {            // one direction: Supabase is right. Only the TAB is fixed, and only when Script Property dm_repair_tab = 1. deliveries is never written or deleted from here.
      if (P.getProperty('dm_repair_tab') === '1') {
        try {
          var items = cmp.extra.concat(cmp.different).map(function (u) { return { rec: sb.rows[u], state: 'pending_update', dirty: null }; });
          if (items.length) dmWriteSheet_(items);
          repaired = true;
        } catch (er2) { repairNote = ' Tab repair failed: ' + er2; }
      }
    }
    if (!clean && !dm && dsOn_()) {
      try {
        var fix = cmp.missing.concat(cmp.different).map(function (u) { return s.rows[u]; });
        if (fix.length) dsUpsert_(fix);
        if (cmp.extra.length) for (var i = 0; i < cmp.extra.length; i += 100) {
          var part = cmp.extra.slice(i, i + 100).filter(function (u) { return /^[A-Za-z0-9_\-]+$/.test(u); });
          if (part.length) piSbCall_('delete', DS_TABLE + '?legacy_row_key=in.(' + part.map(function (u) { return '"' + u + '"'; }).join(',') + ')', null, 'return=minimal');
        }
        repaired = true;
      } catch (er) { repairNote = ' Repair failed: ' + er; }
    }
    var secs = Math.round((Date.now() - t0) / 100) / 10;
    var details = { byCol: cmp.byCol, samples: cmp.samples, noJor: s.noJor, blankUid: s.blankUid.length, dupUid: Object.keys(s.dupUid).length,
      missingSample: cmp.missing.slice(0, 10), extraSample: cmp.extra.slice(0, 10), off: !dsOn_(), stats: (function () { try { return JSON.parse(P.getProperty('ds_stats') || '{}'); } catch (e) { return {}; } })() };
    piSbCall_('post', DS_LOG_TABLE, [{ day: dsDay_(), sheet_rows: cmp.sheetRows, sb_rows: cmp.sbRows, missing: cmp.missing.length, extra: cmp.extra.length,
      different: cmp.different.length, repaired: repaired, clean: clean, secs: secs, details: details }], 'return=minimal');
    dsStat_('compare', secs, cmp.sheetRows);
    if (!clean) {
      var body = (dm ? 'ONE DIRECTION: Supabase is the main record. "Missing in Supabase" below means rows that exist only in the tab (hand edits or a writer that is not moved yet); they are not deleted. "Only in Supabase" and "Different" are rows the tab lacks or has wrong.\n\n' : '') + 'The Delivery tab and Supabase (public.deliveries) did not match tonight.\n\nSheet rows ' + cmp.sheetRows + ', Supabase rows ' + cmp.sbRows +
        '\nMissing in Supabase: ' + cmp.missing.length + '\nOnly in Supabase: ' + cmp.extra.length + '\nDifferent: ' + cmp.different.length +
        '\nBy column: ' + JSON.stringify(cmp.byCol) + '\n\nExamples:\n' + cmp.samples.map(function (x) { return x.jo + ' ' + x.col + ': sheet "' + x.sheet + '" / Supabase "' + x.sb + '"'; }).join('\n') +
        '\n\n' + (dm ? (repaired ? 'The tab was repaired from Supabase.' : 'Nothing was repaired (Script Property dm_repair_tab is not 1).') : (repaired ? 'Supabase was repaired from the sheet.' : 'Supabase was NOT repaired' + (dsOn_() ? '.' : ' (ds_off is on).'))) + repairNote +
        (dm ? '' : '\nThe Delivery tab is still the main record. A night with differences does not count toward the 3 clean days.');
      MailApp.sendEmail(Session.getEffectiveUser().getEmail(), 'Lavar: Delivery tab vs Supabase had differences', body);
    }
  } catch (err) {
    Logger.log('dsNightlyCompare ' + err);
    try { MailApp.sendEmail(Session.getEffectiveUser().getEmail(), 'Lavar: Delivery vs Supabase compare could not run', String(err)); } catch (e2) { /* nothing more to do */ }
  } finally { if (locked) lock.releaseLock(); }
}

/** How many nights in a row were clean (latest run of each day), from delivery_compare_log. */
function dsCleanStreak() {
  var r = piSbCall_('get', DS_LOG_TABLE + '?select=day,clean,missing,extra,different,secs&order=id.desc&limit=60');
  if (r.code !== 200) throw new Error('read log ' + r.code + ' ' + r.text);
  var latest = {}, days = [];
  r.data.forEach(function (x) { if (!(x.day in latest)) { latest[x.day] = x; days.push(x.day); } });
  days.sort().reverse();
  var streak = 0; for (var i = 0; i < days.length && latest[days[i]].clean; i++) streak++;
  var text = 'Clean nights in a row: ' + streak + '\n' + days.slice(0, 10).map(function (d) { var x = latest[d]; return d + ': ' + (x.clean ? 'clean' : 'missing ' + x.missing + ', extra ' + x.extra + ', different ' + x.different) + ' (' + x.secs + ' s)'; }).join('\n');
  Logger.log(text);
  return text;
}

/** Today's trigger seconds per part (compare, edit, sync, copy). */
function dsShowStats() { var t = PropertiesService.getScriptProperties().getProperty('ds_stats') || '{}'; Logger.log(t); return t; }

/** Installs the nightly compare (03:00 Manila). No edit trigger: hand edits show up as differences in the nightly email. Safe to re-run. */
function dsSetup() {
  if (!(PropertiesService.getScriptProperties().getProperty('SUPABASE_URL') && PropertiesService.getScriptProperties().getProperty('SUPABASE_SERVICE_KEY'))) throw new Error('Add SUPABASE_URL and SUPABASE_SERVICE_KEY in Script Properties first.');
  ScriptApp.getProjectTriggers().forEach(function (t) { var f = t.getHandlerFunction(); if (f === 'dsNightlyCompare' || f === 'dsOnEdit') ScriptApp.deleteTrigger(t); });
  ScriptApp.newTrigger('dsNightlyCompare').timeBased().everyDays(1).atHour(3).inTimezone('Asia/Manila').create();
  Logger.log('Nightly compare at about 03:00 Manila is ON. Switch the side-by-side saves off with Script Property ds_off = 1.');
}
