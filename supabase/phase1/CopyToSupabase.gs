/**
 * One-time full copy of the Lavar raw data tabs into Supabase, with a per-tab totals check.
 * READ-ONLY on the sheets (it never writes to them). Safe to re-run: rows are upserted by legacy_row_key.
 *
 * SETUP (once):
 *  1. script.google.com > New project, name it "Lavar copy to Supabase", paste this file.
 *  2. Project Settings > Script properties, add:
 *       SUPABASE_URL         = https://pylswvoyjebxvdlicqms.supabase.co
 *       SUPABASE_SERVICE_KEY = service_role key (Supabase dashboard > Project Settings > API). Keep it here only.
 *  3. Run  testOneRowPerTab()  first. Approve the permissions. It sends nothing; it logs the first mapped row of
 *     each tab so you can see the mapping works (View > Logs / Execution log).
 *  4. Run  runCopy().  It works through all tabs in order and re-schedules itself every minute until done
 *     (Apps Script stops a run after 6 minutes). Progress is kept, so closing the browser is fine.
 *  5. When the log says "COPY FINISHED", run  verifyAll().  It creates a spreadsheet "Lavar copy check <date>" in your Drive
 *     with one row per tab: rows in sheet vs rows in Supabase, amount total in sheet vs Supabase, and PASS/CHECK.
 *  The Delivery tab job (id 'deliveries') uses the same mapper as DeliverySync.js; run it alone with copyOneJob('deliveries'), NOT runCopy() (which copies every tab).
 *  Other helpers: copyOneJob('payments_standard') to redo one tab, resetCopy() to start over from the first tab.
 */

var TZ_FALLBACK = 'Asia/Manila';
var BATCH = 500;
var MAX_RUN_MS = 5 * 60 * 1000;

var FILES = {
  pay: '1Z5AYTJe6GH0V5zF2-l0E48Oy9dwDezuVv-KTPc8GdH8',   // LavarPaymentsFile
  audit: '1sNFv4EZney928hLz8zSjY6i7buAPG4DOHP0l1VF2Mcs',  // Lavarauditfile
  posraw: '1PHoO3BshSXkv7ExXPiT3DfpTLADzCbSp3Aa0qkZT8W0', // LavarPOSRaw (GCash / banks)
  freebie: '1lgYM5Vi5Atkn2mB28ONnvWVXzNNBTOkCrD2OeSec-bA', // LavarFreeBieFile (POS history)
  pickup: '1j6_dUObTmC479ol5FNQ-JjozhBVbQXM6ZMM5Vf96MO8',  // LavarSiteDb2_Pickup
  fold: '1Y8czxgFdDx3Wd5QXN85QD1LNoR-yIRUe2L0KTq0bJuc'     // LAVARFOLDDB
};

/* ---------- value helpers ---------- */
var CTX = { tz: TZ_FALLBACK };
function s(v) { if (v === null || v === undefined) return null; var t = (v instanceof Date) ? toTs(v) : String(v).trim(); return t === '' ? null : t; }
function txt(v) { if (v instanceof Date) return toTs(v); if (typeof v === 'number') return String(v); return s(v); }
function jo(v) { var t = s(v); if (t === null) return null; t = t.replace(/^#/, '').replace(/\.0+$/, ''); return t === '' ? null : t; }
function toTs(v) {
  if (v instanceof Date) return isNaN(v) ? null : Utilities.formatDate(v, CTX.tz, "yyyy-MM-dd'T'HH:mm:ssXXX");
  var t = (v === null || v === undefined) ? '' : String(v).trim(); if (!t) return null;
  var m = t.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})(?: (\d{1,2}):(\d{2})(?::(\d{2}))?)?$/);
  if (m) return m[3] + '-' + pad(m[1]) + '-' + pad(m[2]) + 'T' + pad(m[4] || 0) + ':' + pad(m[5] || 0) + ':' + pad(m[6] || 0) + '+08:00';
  m = t.match(/^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2}))?)?/);
  if (m) return m[1] + '-' + m[2] + '-' + m[3] + 'T' + pad(m[4] || 0) + ':' + pad(m[5] || 0) + ':' + pad(m[6] || 0) + '+08:00';
  return null;
}
function pad(n) { n = String(n); return n.length < 2 ? '0' + n : n; }
function toDate(v) {
  if (v instanceof Date) return isNaN(v) ? null : Utilities.formatDate(v, CTX.tz, 'yyyy-MM-dd');
  var t = toTs(v); return t ? t.substring(0, 10) : null;
}
function toNum(v) {
  if (typeof v === 'number') return isFinite(v) ? v : null;
  var t = s(v); if (!t) return null;
  t = t.replace(/[₱,\s]/g, ''); if (/^\(.*\)$/.test(t)) t = '-' + t.slice(1, -1);
  return /^-?\d+(\.\d+)?$/.test(t) ? Number(t) : null;
}
function toBool(v) { if (v === true) return true; var t = s(v); return t ? /^(true|yes|y|x|1|✓|✔)$/i.test(t) : false; }
// keep the original text when a value could not be converted, so nothing is silently lost
function keep(extra, name, raw, converted) { var r = s(raw); if (r !== null && converted === null) extra[name] = r; }

/* ---------- row reader: by header name (first line, lower case) ---------- */
function mkHeader(headers) {
  var idx = {};
  headers.forEach(function (h, i) { var k = String(h).replace(/^\uFEFF/, '').split('\n')[0].trim().toLowerCase(); if (k && !(k in idx)) idx[k] = i; });
  return function (row, name) { var k = name.toLowerCase(); if (k in idx) return row[idx[k]]; for (var key in idx) if (key.indexOf(k) === 0) return row[idx[key]]; return ''; };
}

/* ---------- job definitions ---------- */
// map(r, g, rowNo) returns a record for the table, or null to skip a blank row. g(r,'Header') reads by header name.
var JOBS = [
  { id: 'payments_standard', file: 'pay', tab: 'Payments', table: 'payments', sum: 'amount', positional: true,
    map: function (r, g, n) {
      if (!s(r[0]) && !s(r[5]) && !s(r[3])) return null; var x = {};
      var amt = toNum(r[5]), pd = toDate(r[1]), ts = toTs(r[0]); keep(x, 'raw_amount', r[5], amt); keep(x, 'raw_date', r[1], pd); keep(x, 'raw_timestamp', r[0], ts);
      return { kind: 'standard', entered_at: ts, pay_date: pd, payment_type: s(r[2]), jo_number: jo(r[3]), customer_name: s(r[4]), amount: amt,
        comments: s(r[6]), unique_id: s(r[7]), eau: toBool(r[8]), receipts: txt(r[9]), pos_paid: txt(r[10]), extra: x,
        legacy_row_key: s(r[7]) || ('payments:r' + n) };
    } },
  { id: 'payments_newload', file: 'pay', tab: 'Payments', table: 'payments', sum: 'amount', positional: true, firstCol: 18, lastCol: 25,
    map: function (r, g, n) {  // block R:Y (Timestamp, Date, JO#, Customer, Amount, Comments, UniqueID, PayforNewLoad)
      if (!s(r[0]) && !s(r[4])) return null; var x = {};
      var amt = toNum(r[4]), pd = toDate(r[1]), ts = toTs(r[0]); keep(x, 'raw_amount', r[4], amt); keep(x, 'raw_date', r[1], pd);
      return { kind: 'new_load', entered_at: ts, pay_date: pd, payment_type: s(r[7]), jo_number: jo(r[2]), customer_name: s(r[3]), amount: amt,
        comments: s(r[5]), unique_id: s(r[6]), extra: x, legacy_row_key: s(r[6]) || ('payments_newload:r' + n) };
    } },
  { id: 'expense_details', file: 'pay', tab: 'ExpenseDetails', table: 'expense_details', sum: 'amount', positional: true, firstCol: 1, lastCol: 6,
    map: function (r, g, n) {
      if (!s(r[0]) && !s(r[2])) return null; return { expense_date: toDate(r[0]), purpose: s(r[1]), amount: toNum(r[2]), comments: s(r[3]), unique_id: s(r[4]), temp_id: s(r[5]),
        legacy_row_key: s(r[4]) || ('expense_details:r' + n) };
    } },
  { id: 'daily_comments', file: 'pay', tab: 'CommentsData', table: 'daily_comments', sum: 'final_take_home', positional: true, firstCol: 1, lastCol: 8,
    map: function (r, g, n) {
      var d = toDate(r[0]); if (!d) return null;
      return { audit_date: d, expenses: toNum(r[1]), cash_fund: toNum(r[2]), cash_fund_next_day: toNum(r[3]), general_comments: s(r[4]), reported_cash: toNum(r[5]),
        reported_entry_after_audit: toNum(r[6]), final_take_home: toNum(r[7]), legacy_row_key: 'comments:' + d };
    } },
  { id: 'jo_notes', file: 'pay', tab: 'JONotes', table: 'jo_notes',
    map: function (r, g, n) {
      if (!s(g(r, 'JO#')) && !s(g(r, 'Note'))) return null;
      return { jo_number: jo(g(r, 'JO#')) || '', note: s(g(r, 'Note')), author: s(g(r, 'Author')), noted_at: toTs(g(r, 'Timestamp')), unique_id: s(g(r, 'UniqueID')),
        edited_at: toTs(g(r, 'EditedAt')), edited_by: s(g(r, 'EditedBy')), deleted_at: toTs(g(r, 'DeletedAt')), deleted_by: s(g(r, 'DeletedBy')),
        edit_history: s(g(r, 'EditHistory')) ? { raw: s(g(r, 'EditHistory')) } : null, purpose: s(g(r, 'Purpose')),
        legacy_row_key: s(g(r, 'UniqueID')) || ('jo_notes:r' + n) };
    } },
  { id: 'date_unlocks', file: 'pay', tab: 'EditUnlocks', table: 'date_unlocks',
    map: function (r, g, n) {
      var d = toDate(g(r, 'Date')); if (!d) return null;
      return { unlock_date: d, unlocked_at: toTs(g(r, 'UnlockedAt')), expires_at: toTs(g(r, 'ExpiresAt')), unlocked_by: s(g(r, 'UnlockedBy')), note: s(g(r, 'Note')),
        revoked_at: toTs(g(r, 'RevokedAt')), unique_id: s(g(r, 'UniqueID')), legacy_row_key: s(g(r, 'UniqueID')) || ('date_unlocks:r' + n) };
    } },
  { id: 'admin_notes_admin', file: 'pay', tab: 'AdminNotes', table: 'admin_notes', positional: true, firstCol: 1, lastCol: 2,
    map: function (r, g, n) { var d = toDate(r[0]); if (!d && !s(r[1])) return null; return { note_date: d, kind: 'admin', comment: s(r[1]), legacy_row_key: 'adminnotes:a:r' + n }; } },
  { id: 'admin_notes_gcash', file: 'pay', tab: 'AdminNotes', table: 'admin_notes', positional: true, firstCol: 5, lastCol: 6,
    map: function (r, g, n) { var d = toDate(r[0]); if (!d && !s(r[1])) return null; return { note_date: d, kind: 'gcash_audit', comment: s(r[1]), legacy_row_key: 'adminnotes:g:r' + n }; } },
  { id: 'gcash_audit_jo', file: 'pay', tab: 'GcashAuditJO', table: 'gcash_audit_jo',
    map: function (r, g, n) {
      var j = jo(g(r, 'JO#')); if (!j) return null;
      return { jo_number: j, verified: toBool(g(r, 'Verified')), note: s(g(r, 'Note')), ref_number: txt(g(r, 'Ref#')), updated_by: s(g(r, 'Updated By')), updated_at_src: toTs(g(r, 'Updated At')),
        history: s(g(r, 'History')) ? { raw: s(g(r, 'History')) } : null, matched_gcash_ref: txt(g(r, 'Matched GCash Ref')), no_ref_found: toBool(g(r, 'Manual: NO ref# Found')),
        flagged_by_at: s(g(r, 'Flagged By / At')), corrected_ref: txt(g(r, 'Corrected Ref#')), original_ref_info: s(g(r, 'Original Ref# / By / At')), note_pictures: s(g(r, 'Note Pictures')),
        exempt: toBool(g(r, 'Exempt this JO#')), exempt_reason: s(g(r, 'Exempt Reason / By / At')), legacy_row_key: 'gaj:' + j };
    } },
  { id: 'gcash_audit_exempt', file: 'pay', tab: 'GcashAuditExempt', table: 'gcash_audit_exempt',
    map: function (r, g, n) { var c = s(g(r, 'Customer')); if (!c) return null; return { customer: c, reason: s(g(r, 'Reason')), added_by: s(g(r, 'Added By')), added_at: toTs(g(r, 'Added At')), legacy_row_key: s(g(r, 'Key')) || ('gae:' + c) }; } },
  { id: 'photo_adjust', file: 'pay', tab: 'PhotoAdjust', table: 'photo_adjust', onConflict: 'drive_file_id',
    map: function (r, g, n) { var f = s(g(r, 'File ID')); if (!f) return null; return { drive_file_id: f, brightness: toNum(g(r, 'Brightness %')), contrast: toNum(g(r, 'Contrast %')), sharpen: toNum(g(r, 'Sharpen')), rotation: toNum(g(r, 'Rotation')), saved_by: s(g(r, 'Saved By')), saved_at: toTs(g(r, 'Saved At')) }; } },

  { id: 'gcash_transactions', file: 'posraw', tab: 'Gcash', table: 'gcash_transactions', sum: 'amount_paid',
    map: function (r, g, n) {
      var ref = txt(g(r, 'Transaction number')); if (!ref && !s(g(r, 'Transaction date'))) return null; var x = {};
      var amt = toNum(g(r, 'Amount Paid')); keep(x, 'raw_amount', g(r, 'Amount Paid'), amt);
      var d = g(r, 'Transaction date'), ts = toTs(d); keep(x, 'raw_date', d, ts);
      return { txn_date: ts, transfer: s(g(r, 'Transfer')), from_name: s(g(r, 'From')), source_number: txt(g(r, 'Source Number')), to_name: s(g(r, 'To')), recipient_number: txt(g(r, 'Recepient Number')),
        ref_number: ref, amount_paid: amt, total_amount: toNum(g(r, 'Total Amount')), corrected_name: null, extra: x, legacy_row_key: 'gcash:' + (ref || ('r' + n)) };
    } },
  { id: 'other_online_banking', file: 'posraw', tab: 'Other Online Banking', table: 'other_online_banking', sum: 'amount',
    map: function (r, g, n) {
      var ref = txt(g(r, 'Ref#')); if (!ref && !s(g(r, 'Transaction Date'))) return null; var x = {};
      var amt = toNum(g(r, 'Amount')); keep(x, 'raw_amount', g(r, 'Amount'), amt);
      return { txn_date: toTs(g(r, 'Transaction Date')), ref_number: ref, amount: amt, bank: s(g(r, 'Bank')), ending_account: txt(g(r, 'Ending Accnt Number')), extra: x, legacy_row_key: 'bank:' + (ref || ('r' + n)) };
    } },
  { id: 'gcash_multi_mapping', file: 'posraw', tab: 'GcashMultiMapping', table: 'gcash_multi_mapping',
    map: function (r, g, n) { var o = txt(g(r, 'Original GCash Ref#')); if (!o) return null; return { mapped_at: toTs(g(r, 'Timestamp')), original_ref: o, jo_number: jo(g(r, 'Associated JO#')), status: s(g(r, 'Status')), legacy_row_key: 'gmm:' + o + ':' + (jo(g(r, 'Associated JO#')) || n) }; } },
  { id: 'registered_gcash_numbers', file: 'posraw', tab: 'RegisteredGcashNumbers', table: 'registered_gcash_numbers',
    map: function (r, g, n) { var nm = s(g(r, 'CustomerCorrectedName')), num = txt(g(r, 'GcashNumber')); if (!nm || !num) return null; return { customer_corrected_name: nm, gcash_number: num, comments: s(g(r, 'Comments')), legacy_row_key: 'rgn:' + num + ':' + nm }; } },
  { id: 'customer_name_corrections', file: 'posraw', tab: 'Corrected Names', table: 'customer_name_corrections',
    map: function (r, g, n) { var o = s(g(r, 'Orignal')), c = s(g(r, 'Corrected')); if (!o || !c) return null; return { original: o, corrected: c, legacy_row_key: 'cn:' + (s(g(r, 'ID')) || n) }; } },

  // Delivery tab: uses the shared mapper (same code as DeliverySync.js in the Delivery Chat script) so the nightly compare matches by construction.
  // Rows with no JOR (junk rows with only a timestamp and a UID) and rows with a blank unique id are skipped; run dsAudit() in the Delivery Chat script to count them.
  { id: 'deliveries', file: 'pickup', tab: 'Delivery', table: 'deliveries', sum: 'gcash_trans_amount', hdr: 'ds',
    map: function (r, g, n, h) { var rec = dsMapRow_(r, h); return rec && rec.unique_id ? rec : null; } },
  { id: 'pickup_requests', file: 'pickup', tab: 'PickupReq', table: 'pickup_requests', sum: 'paid_amount',
    map: function (r, g, n) {
      if (!s(g(r, 'name')) && !s(g(r, 'unique_id'))) return null; var x = {}; var amt = toNum(g(r, 'paidamount')); keep(x, 'raw_paidamount', g(r, 'paidamount'), amt);
      return { customer_name: s(g(r, 'name')), pickup_location: s(g(r, 'PickupLocation')), pickup_date: toDate(g(r, 'dateofpickup')), pickup_time: txt(g(r, 'timeofpickup')), delivery_staff: s(g(r, 'DeliveryStaff')),
        request_type: s(g(r, 'request_type')), comments: s(g(r, 'Comments')), submitted_at: toTs(g(r, 'timestamp')), unique_id: s(g(r, 'unique_id')), media1: s(g(r, 'media')), media2: s(g(r, 'media2')), media3: s(g(r, 'media3')),
        pickup_pic: s(g(r, 'Pickup Pic')), delivery_jo: jo(g(r, 'Del JO#')), folded_jo: s(g(r, 'FoldedJO')), dropoff_media: s(g(r, 'dropoffrequestmedia')), dropoff_media1: s(g(r, 'dropoffrequestmedia1')),
        inshop_pickup_pic: s(g(r, 'InshopPickupPic')), shop_payment: s(g(r, 'shop_payment')), gcash_6digit: txt(g(r, '6DigitGcash')), paid_amount: amt, extra: x, legacy_row_key: s(g(r, 'unique_id')) || ('pickup_requests:r' + n) };
    } },
  { id: 'pickups', file: 'pickup', tab: 'Pickup', table: 'pickups',
    map: function (r, g, n) {
      if (!s(g(r, 'name')) && !s(g(r, 'unique_id'))) return null;
      return { customer_name: s(g(r, 'name')), pickup_location: s(g(r, 'PickupLocation')), pickup_date: toDate(g(r, 'dateofpickup')), pickup_time: txt(g(r, 'timeofpickup')), delivery_staff: s(g(r, 'DeliveryStaff')),
        pay_method: s(g(r, 'PickupPayMethod')), comments: s(g(r, 'Comments')), submitted_at: toTs(g(r, 'timestamp')), unique_id: s(g(r, 'unique_id')), media1: s(g(r, 'media')), media2: s(g(r, 'media2')), media3: s(g(r, 'media3')),
        pickup_request_id: s(g(r, 'pickuprequestid')), legacy_row_key: s(g(r, 'unique_id')) || ('pickups:r' + n) };
    } },
  { id: 'admin_comments', file: 'pickup', tab: 'AdminComments', table: 'admin_comments',
    map: function (r, g, n) {
      if (!s(g(r, 'JO#')) && !s(g(r, 'Comments'))) return null;
      return { jo_number: jo(g(r, 'JO#')), comments: s(g(r, 'Comments')), commented_at: toTs(g(r, 'TimeStamp')), unique_id: s(g(r, 'unique_id')), resolution: s(g(r, 'Resolution')),
        customer_name: s(g(r, 'CustomerName')), assigned_to: s(g(r, 'Assigned To')), legacy_row_key: s(g(r, 'unique_id')) || ('admin_comments:r' + n) };
    } },

  { id: 'audits', file: 'audit', tab: 'Audit', table: 'audits', sum: 'amount',
    map: function (r, g, n) {
      var j = jo(g(r, 'JOR')); if (!j && !s(g(r, 'Name'))) return null; var x = {}; var amt = toNum(g(r, 'Amount')); keep(x, 'raw_amount', g(r, 'Amount'), amt);
      return { audit_date: toDate(g(r, 'Audt Date')), jo_number: j, date_created: toTs(g(r, 'Date Created')), customer_name: s(g(r, 'Name')), amount: amt, date_paid: toTs(g(r, 'Date Paid')),
        pay_type: s(g(r, 'Pay Type')), comments: s(g(r, 'Comments')), added_jo: s(g(r, 'AddedJO')), reported: s(g(r, 'Reported')), admin_comments: s(g(r, 'Admin Comments')), gcash_name: s(g(r, 'GcashName')),
        gcash_no: txt(g(r, 'GcashNo')), already_reported: s(g(r, 'Already Reported')), pickup: s(g(r, 'Pickup')), del_pics1: s(g(r, 'Del Pics1')), del_pics2: s(g(r, 'Del Pics2')), del_pics3: s(g(r, 'Del Pics3')),
        inshop_pickup_pic: s(g(r, 'InshopPickupPic')), dropoff_media: s(g(r, 'dropoffrequestmedia')), dropoff_media1: s(g(r, 'dropoffrequestmedia1')), unresolved_issue: s(g(r, 'Unresolved Issue')), extra: x,
        legacy_row_key: 'audit:r' + n };   // Audit has no unique id; row number is the key (the Audit tab is append-only)
    } },

  { id: 'fold_responses', file: 'fold', tab: 'Form Responses 1', table: 'fold_responses',
    map: function (r, g, n) {
      if (!s(g(r, 'Timestamp')) && !s(g(r, 'JO NUMBER'))) return null;
      return { submitted_at: toTs(g(r, 'Timestamp')), jo_number: jo(g(r, 'JO NUMBER')), bags: txt(g(r, 'NUMBER OF BAGS')), folder_name: s(g(r, 'NAME OF FOLDER')), fold_times: s(g(r, 'Time of Folds')),
        comments: s(g(r, 'Comments')), fold_date: toDate(g(r, 'Date of Fold')), admin_comment: s(g(r, 'Admin Comment')), legacy_row_key: 'fold:r' + n };
    } },

  // POS history is last and largest (~160k rows, takes many 1-minute continuations)
  { id: 'pos_lines', file: 'freebie', tab: 'tblQueryUnionRAWALL', table: 'pos_lines', sum: 'total_amount', big: true,
    map: function (r, g, n) {
      var j = jo(g(r, 'JONUmber')); if (!j && !s(g(r, 'ID'))) return null; var x = {}; var tot = toNum(g(r, 'TOTALAMOUNT')); keep(x, 'raw_total', g(r, 'TOTALAMOUNT'), tot);
      return { pos_id: txt(g(r, 'ID')), line_date: toDate(g(r, 'Date')), jo_number: j, date_created: toTs(g(r, 'DATECREATED')), customer: s(g(r, 'CUSTOMER')), services: s(g(r, 'SERVICES')), service_name: s(g(r, 'SERVICENAME')),
        amount: toNum(g(r, 'AMOUNT')), total_amount: tot, discount_name: s(g(r, 'DISCOUNTNAME')), discount: toNum(g(r, 'DISCOUNT')), discounted_amount: toNum(g(r, 'DISCOUNTEDAMOUNT')), points_used: toNum(g(r, 'POINTSUSED')),
        collection: s(g(r, 'COLLECTION')), date_paid: toTs(g(r, 'DATEPAID')), payment_method: s(g(r, 'PAYMENTMETHOD')), partial_payment: toNum(g(r, 'PARTIALPAYMENT')), balance: toNum(g(r, 'BALANCE')),
        source_file: 'tblQueryUnionRAWALL', extra: x, legacy_row_key: 'pos:r' + n };
    } }
];

/* ---------- shared Delivery mapper ---------- */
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

/* ---------- Supabase REST ---------- */
// Authorization: Bearer only for the old JWT keys (start with eyJ); the new secret keys go in apikey only
function sbHeaders_(key, extra) {
  var h = { apikey: key };
  if (/^eyJ/.test(key)) h.Authorization = 'Bearer ' + key;
  for (var k in (extra || {})) h[k] = extra[k];
  return h;
}
function cfg() {
  var p = PropertiesService.getScriptProperties();
  var url = p.getProperty('SUPABASE_URL'), key = p.getProperty('SUPABASE_SERVICE_KEY');
  if (!url || !key) throw new Error('Set SUPABASE_URL and SUPABASE_SERVICE_KEY in Project Settings > Script properties');
  return { url: url.replace(/\/$/, ''), key: key };
}
function upsert(table, rows, onConflict) {
  var c = cfg();
  var res = UrlFetchApp.fetch(c.url + '/rest/v1/' + table + '?on_conflict=' + onConflict, {
    method: 'post', contentType: 'application/json', payload: JSON.stringify(rows), muteHttpExceptions: true,
    headers: sbHeaders_(c.key, { Prefer: 'resolution=merge-duplicates,return=minimal,missing=default' }) });
  if (res.getResponseCode() >= 300) throw new Error(table + ' upsert failed ' + res.getResponseCode() + ': ' + res.getContentText().slice(0, 400));
}
function dbCheck(table, sumCol) {
  var c = cfg();
  var res = UrlFetchApp.fetch(c.url + '/rest/v1/rpc/copy_check', { method: 'post', contentType: 'application/json', muteHttpExceptions: true,
    payload: JSON.stringify({ tbl: table, amt_col: sumCol || null }), headers: sbHeaders_(c.key) });
  if (res.getResponseCode() >= 300) throw new Error('copy_check failed ' + res.getContentText().slice(0, 300));
  var j = JSON.parse(res.getContentText()); j = Array.isArray(j) ? j[0] : j; return { n: Number(j.n), total: j.total === null ? null : Number(j.total) };
}
function cleanTestRows() { // removes the 5 no-key test rows from the earlier 139-row test slice (the others are overwritten by key)
  var c = cfg();
  UrlFetchApp.fetch(c.url + "/rest/v1/payments?legacy_row_key=like.payments:nokey:*", { method: 'delete', headers: sbHeaders_(c.key), muteHttpExceptions: true });
}

/* ---------- running one job (resumable) ---------- */
function stateGet() { var t = PropertiesService.getScriptProperties().getProperty('COPY_STATE'); return t ? JSON.parse(t) : { job: 0, row: 2, stats: {} }; }
function stateSet(st) { PropertiesService.getScriptProperties().setProperty('COPY_STATE', JSON.stringify(st)); }
function resetCopy() { PropertiesService.getScriptProperties().deleteProperty('COPY_STATE'); removeTriggers(); Logger.log('Reset. Run runCopy() to start from the first tab.'); }
function removeTriggers() { ScriptApp.getProjectTriggers().forEach(function (t) { if (t.getHandlerFunction() === 'runCopy') ScriptApp.deleteTrigger(t); }); }

function openSheet(job) {
  var ss = SpreadsheetApp.openById(FILES[job.file]); CTX.tz = ss.getSpreadsheetTimeZone() || TZ_FALLBACK;
  var sh = ss.getSheetByName(job.tab); if (!sh) throw new Error('Tab not found: ' + job.tab + ' in ' + job.file);
  return sh;
}

// returns true when the job is finished, false when it ran out of time
function runJob(job, st, deadline) {
  var sh = openSheet(job); var last = sh.getLastRow(), lastCol = sh.getLastColumn();
  var headers = sh.getRange(1, 1, 1, lastCol).getValues()[0]; var g = mkHeader(headers);
  var hdr = { norm: headers.map(dsNorm_), raw: headers };
  var c0 = (job.firstCol || 1), c1 = (job.lastCol || lastCol), width = c1 - c0 + 1;
  var stat = st.stats[job.id] || (st.stats[job.id] = { sent: 0, dup: 0, skipped: 0, sum: 0, bad: 0 });
  if (job.id === 'payments_standard' && st.row === 2) cleanTestRows();
  var CH = job.big ? 2000 : 1000;
  while (st.row <= last) {
    if (Date.now() > deadline) return false;
    var n = Math.min(CH, last - st.row + 1);
    var values = sh.getRange(st.row, c0, n, width).getValues(); // Date objects, numbers, strings
    var byKey = {}, order = [];
    for (var i = 0; i < n; i++) {
      var rowNo = st.row + i, rec;
      try { rec = job.map(values[i], g, rowNo, hdr); } catch (e) { stat.bad++; continue; }
      if (!rec) { stat.skipped++; continue; }
      var key = rec.legacy_row_key || rec[job.onConflict];
      if (key in byKey) { stat.dup++; } else { order.push(key); }
      byKey[key] = rec;
    }
    var out = order.map(function (k) { return byKey[k]; });
    for (var b = 0; b < out.length; b += BATCH) upsert(job.table, out.slice(b, b + BATCH), job.onConflict || 'legacy_row_key');
    stat.sent += out.length;
    if (job.sum) out.forEach(function (rec) { var v = rec[job.sum]; if (typeof v === 'number') stat.sum += v; });
    st.row += n; stateSet(st);
  }
  return true;
}

function runCopy() {
  removeTriggers();
  var st = stateGet(), deadline = Date.now() + MAX_RUN_MS;
  while (st.job < JOBS.length) {
    var job = JOBS[st.job];
    Logger.log('Job ' + (st.job + 1) + '/' + JOBS.length + ' ' + job.id + ' from row ' + st.row);
    var done = runJob(job, st, deadline);
    if (!done) { stateSet(st); ScriptApp.newTrigger('runCopy').timeBased().after(60 * 1000).create(); Logger.log('Paused at ' + job.id + ' row ' + st.row + '; continues automatically in 1 minute.'); return; }
    Logger.log('Finished ' + job.id + ': ' + JSON.stringify(st.stats[job.id]));
    st.job++; st.row = 2; stateSet(st);
  }
  Logger.log('COPY FINISHED. Now run verifyAll().');
}

function copyOneJob(id) { // e.g. copyOneJob('payments_standard'); ignores the resume position
  var st = { job: 0, row: 2, stats: {} };
  var job = JOBS.filter(function (j) { return j.id === id; })[0]; if (!job) throw new Error('Unknown job ' + id);
  var old = stateGet(); var all = old.stats || {};
  if (!runJob(job, st, Date.now() + MAX_RUN_MS)) Logger.log('Ran out of time; use runCopy() for big tabs.');
  all[id] = st.stats[id]; old.stats = all; stateSet(old); Logger.log(id + ' ' + JSON.stringify(st.stats[id]));
}

/* ---------- dry run: show the first mapped row of every tab, send nothing ---------- */
function testOneRowPerTab() {
  JOBS.forEach(function (job) {
    try {
      var sh = openSheet(job), lastCol = sh.getLastColumn();
      var headers = sh.getRange(1, 1, 1, lastCol).getValues()[0], g = mkHeader(headers);
      var c0 = job.firstCol || 1, c1 = job.lastCol || lastCol, rows = Math.min(30, sh.getLastRow() - 1);
      var vals = sh.getRange(2, c0, Math.max(rows, 1), c1 - c0 + 1).getValues(), shown = false;
      for (var i = 0; i < vals.length && !shown; i++) { var rec = job.map(vals[i], g, 2 + i, { norm: headers.map(dsNorm_), raw: headers }); if (rec) { Logger.log(job.id + ' (' + sh.getLastRow() + ' rows): ' + JSON.stringify(rec)); shown = true; } }
      if (!shown) Logger.log(job.id + ': no mappable row in the first 30 rows (' + sh.getLastRow() + ' rows total)');
    } catch (e) { Logger.log(job.id + ' ERROR: ' + e.message); }
  });
}

/* ---------- verification: sheet side vs Supabase side ---------- */
function verifyAll() {
  var st = stateGet(), rows = [['Tab', 'Supabase table', 'Rows read from sheet', 'Blank rows skipped', 'Duplicate keys merged', 'Rows sent', 'Rows in Supabase', 'Row diff', 'Amount column', 'Total sent', 'Total in Supabase', 'Total diff', 'Result']];
  var perTable = {};
  JOBS.forEach(function (job) { var sidx = st.stats[job.id]; if (!sidx) return; var t = perTable[job.table] || (perTable[job.table] = { sent: 0, sum: 0, jobs: [], sumCol: job.sum || null }); t.sent += sidx.sent; t.sum += sidx.sum; t.jobs.push(job.id); });
  JOBS.forEach(function (job) {
    var sidx = st.stats[job.id]; if (!sidx) { rows.push([job.tab, job.table, 'NOT COPIED YET']); return; }
    var pt = perTable[job.table], db = dbCheck(job.table, pt.sumCol), first = pt.jobs[0] === job.id;
    var rd = sidx.sent + sidx.skipped + sidx.dup;
    var ok = first ? (db.n === pt.sent && (pt.sumCol === null || Math.abs(db.total - pt.sum) < 0.005)) : null;
    rows.push([job.tab + (job.firstCol ? ' (cols ' + job.firstCol + '-' + job.lastCol + ')' : ''), job.table, rd, sidx.skipped, sidx.dup, sidx.sent,
      first ? db.n : '(see first row of this table)', first ? db.n - pt.sent : '', pt.sumCol || '', first ? Math.round(pt.sum * 100) / 100 : '', first && db.total !== null ? db.total : '',
      first && db.total !== null ? Math.round((db.total - pt.sum) * 100) / 100 : '', first ? (ok ? 'PASS' : 'CHECK') : '']);
  });
  var ss = SpreadsheetApp.create('Lavar copy check ' + Utilities.formatDate(new Date(), TZ_FALLBACK, 'yyyy-MM-dd HH:mm'));
  ss.getActiveSheet().getRange(1, 1, rows.length, rows[0].length).setValues(rows.map(function (r) { while (r.length < rows[0].length) r.push(''); return r; }));
  Logger.log('Results: ' + ss.getUrl());
  try { MailApp.sendEmail(Session.getEffectiveUser().getEmail(), 'Lavar copy check ready', ss.getUrl()); } catch (e) {}
}
