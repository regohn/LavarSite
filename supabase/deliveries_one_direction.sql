-- One direction (2026-12-31): save to public.deliveries first, a timer writes the Delivery tab. Used only when Script Property dm_on = 1.
-- Applied to project pylswvoyjebxvdlicqms as migration "deliveries_one_direction".
alter table public.deliveries
  add column if not exists sheet_state text not null default 'synced',
  add column if not exists sheet_dirty text[],          -- columns the timer must write for a pending_update (null = the whole row)
  add column if not exists rev integer not null default 0,   -- +1 on every change; the timer clears the mark only if rev is unchanged
  add column if not exists save_msg_id text,            -- the Delivery Chat upload that created the row (Undo uses it)
  add column if not exists save_who text,
  add column if not exists sheet_attempts integer not null default 0,
  add column if not exists sheet_error text;
do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'deliveries_sheet_state_chk') then
    alter table public.deliveries add constraint deliveries_sheet_state_chk check (sheet_state in ('synced','pending_new','pending_update','pending_delete'));
  end if;
end $$;
create index if not exists deliveries_pending_idx on public.deliveries (id) where sheet_state <> 'synced';
create index if not exists deliveries_ref_lc_idx on public.deliveries (lower(btrim(gcash_info)));
create index if not exists deliveries_save_msg_idx on public.deliveries (save_msg_id) where save_msg_id is not null;

-- The ref check and the save happen in one transaction (an advisory lock per ref). JOs typed together share a ref on purpose, so there is no unique index on ref.
create or replace function public.delivery_apply_ops(p_msg text, p_who text, p_ops jsonb) returns jsonb
language plpgsql security definer set search_path = public as $fn$
declare
  op jsonb; pay jsonb; v_jo text; v_ref text; v_no_pay boolean; own text[]; v_dup text; v_row public.deliveries%rowtype; v_found boolean; v_e text;
  v_results jsonb := '[]'::jsonb; v_probs jsonb := '[]'::jsonb; v_dirty text[]; v_pics text[]; v_pic text;
  m1 text; m2 text; m3 text; v_tx timestamptz; v_amt numeric; v_extra jsonb; v_state text; v_uid text; v_mode text; v_noref boolean;
begin
  if exists (select 1 from public.deliveries where save_msg_id = p_msg) then
    return jsonb_build_object('ok', true, 'already', true, 'problems', '[]'::jsonb,
      'results', coalesce((select jsonb_agg(jsonb_build_object('uid', unique_id, 'jo', jo_number, 'mode', 'already') order by id) from public.deliveries where save_msg_id = p_msg), '[]'::jsonb));
  end if;
  -- 1) duplicate refs first, before anything is written
  for op in select value from jsonb_array_elements(p_ops) loop
    if op->>'kind' = 'pay' then
      pay := op->'pay'; v_no_pay := coalesce((pay->>'noPay')::boolean, false); v_ref := btrim(coalesce(pay->>'ref', ''));
      if not v_no_pay and v_ref <> '' and lower(v_ref) not like 'noref%' and v_ref <> '000000' then
        perform pg_advisory_xact_lock(hashtext(lower(v_ref)));
        select coalesce(array_agg(lower(btrim(regexp_replace(x, '^#', '')))), '{}') into own from jsonb_array_elements_text(op->'jos') x;
        select jo_number into v_dup from public.deliveries
          where sheet_state <> 'pending_delete' and lower(btrim(gcash_info)) = lower(v_ref)
            and lower(btrim(regexp_replace(coalesce(jo_number, ''), '^#', ''))) <> all(own) order by id limit 1;
        if found then return jsonb_build_object('ok', false, 'dup', jsonb_build_object('jor', v_dup)); end if;
      end if;
    end if;
  end loop;
  -- 2) apply in order
  for op in select value from jsonb_array_elements(p_ops) order by (value->>'seq')::int loop
    pay := op->'pay'; v_jo := btrim(regexp_replace(op->>'jo', '^#', '')); v_ref := btrim(coalesce(pay->>'ref', ''));
    v_no_pay := coalesce((pay->>'noPay')::boolean, false);
    select * into v_row from public.deliveries where jo_number = v_jo and sheet_state <> 'pending_delete' order by id limit 1;
    v_found := found;
    v_e := case when v_found then btrim(coalesce(v_row.gcash_info, '')) else '' end;
    v_noref := v_e ilike 'noref%';
    v_tx := nullif(pay->>'transactionDateIso', '')::timestamptz;
    v_amt := nullif(pay->>'amount', '')::numeric;

    if op->>'kind' = 'attach' then
      if not v_found then
        v_probs := v_probs || to_jsonb('JO ' || v_jo || ': Target JO# ' || v_jo || ' not found in the Delivery tab');
      elsif v_e = v_ref then
        v_results := v_results || jsonb_build_object('seq', op->'seq', 'uid', v_row.unique_id, 'jo', v_jo, 'mode', 'same');
      elsif v_e <> '' and not v_noref then
        v_probs := v_probs || to_jsonb('JO ' || v_jo || ': already has ref ' || v_e);
      else
        update public.deliveries set gcash_info = v_ref, rev = rev + 1, updated_at = now(), save_who = p_who,
          sheet_state = case when sheet_state = 'pending_new' then 'pending_new' else 'pending_update' end,
          sheet_dirty = case when sheet_state = 'pending_new' or (sheet_state = 'pending_update' and sheet_dirty is null) then sheet_dirty
                             else array(select distinct unnest(coalesce(sheet_dirty, '{}') || array['gcash_info'])) end
          where id = v_row.id;
        v_results := v_results || jsonb_build_object('seq', op->'seq', 'uid', v_row.unique_id, 'jo', v_jo, 'mode', 'attached');
      end if;
      continue;
    end if;

    select coalesce(array_agg(x), '{}') into v_pics from jsonb_array_elements_text(coalesce(op->'pictures', '[]'::jsonb)) x;
    if v_found and (v_no_pay or v_e = '' or v_e = v_ref or v_noref) then
      m1 := v_row.media1; m2 := v_row.media2; m3 := v_row.media3;
      v_dirty := array['payment_type', 'tool_name', 'comments'];
      foreach v_pic in array v_pics loop
        if btrim(coalesce(m1, '')) = '' then m1 := v_pic; v_dirty := v_dirty || 'media1';
        elsif btrim(coalesce(m2, '')) = '' then m2 := v_pic; v_dirty := v_dirty || 'media2';
        elsif btrim(coalesce(m3, '')) = '' then m3 := v_pic; v_dirty := v_dirty || 'media3';
        end if;
      end loop;
      v_extra := coalesce(v_row.extra, '{}'::jsonb) - 'raw_transaction_date';
      if not v_no_pay then
        v_dirty := v_dirty || array['gcash_info', 'gcash_trans_amount', 'transaction_date', 'amount_mismatch_flag', 'date_anomaly_flag', 'old_receipt_flag'];
        if v_tx is null and btrim(coalesce(pay->>'transactionDate', '')) <> '' then v_extra := v_extra || jsonb_build_object('raw_transaction_date', btrim(pay->>'transactionDate')); end if;
      end if;
      update public.deliveries set
        payment_type = pay->>'paymentType', tool_name = op->>'tool',
        gcash_info = case when v_no_pay then gcash_info else v_ref end,
        gcash_trans_amount = case when v_no_pay then gcash_trans_amount else v_amt end,
        transaction_date = case when v_no_pay then transaction_date else v_tx end,
        amount_mismatch_flag = case when v_no_pay then amount_mismatch_flag else nullif(op#>>'{flags,am}', '') end,
        date_anomaly_flag = case when v_no_pay then date_anomaly_flag else nullif(op#>>'{flags,da}', '') end,
        old_receipt_flag = case when v_no_pay then old_receipt_flag else nullif(op#>>'{flags,or}', '') end,
        media1 = m1, media2 = m2, media3 = m3,
        comments = case when coalesce(btrim(comments), '') = '' then op->>'addText' else comments || ' | ' || (op->>'addText') end,
        extra = v_extra, rev = rev + 1, updated_at = now(), save_who = p_who,
        sheet_state = case when sheet_state = 'pending_new' then 'pending_new' else 'pending_update' end,
        sheet_dirty = case when sheet_state = 'pending_new' or (sheet_state = 'pending_update' and sheet_dirty is null) then sheet_dirty
                           else array(select distinct unnest(coalesce(sheet_dirty, '{}') || v_dirty)) end
        where id = v_row.id;
      v_results := v_results || jsonb_build_object('seq', op->'seq', 'uid', v_row.unique_id, 'jo', v_jo, 'mode', 'updated');
    else
      v_uid := op->>'uid';
      v_extra := '{}'::jsonb;
      if not v_no_pay and v_tx is null and btrim(coalesce(pay->>'transactionDate', '')) <> '' then v_extra := jsonb_build_object('raw_transaction_date', btrim(pay->>'transactionDate')); end if;
      insert into public.deliveries (jo_number, delivery_staff, comments, submitted_at, unique_id, media1, media2, media3, customer_name, service_type, payment_type,
          gcash_info, gcash_trans_amount, transaction_date, amount_mismatch_flag, date_anomaly_flag, old_receipt_flag, created_date, pos_amount, pos_name,
          delivered_no_request, tool_name, extra, legacy_row_key, sheet_state, rev, save_msg_id, save_who)
        values (v_jo, p_who, op->>'addText', (op->>'ts')::timestamptz, v_uid, nullif(v_pics[1], ''), nullif(v_pics[2], ''), nullif(v_pics[3], ''),
          nullif(op->>'customer', ''), nullif(op->>'svc', ''), pay->>'paymentType',
          case when v_no_pay then null else nullif(v_ref, '') end, case when v_no_pay then null else v_amt end, case when v_no_pay then null else v_tx end,
          case when v_no_pay then null else nullif(op#>>'{flags,am}', '') end, case when v_no_pay then null else nullif(op#>>'{flags,da}', '') end,
          case when v_no_pay then null else nullif(op#>>'{flags,or}', '') end,
          nullif(op#>>'{pos,created}', '')::timestamptz, nullif(op#>>'{pos,amount}', '')::numeric, nullif(op#>>'{pos,name}', ''),
          nullif(op->>'noreq', ''), op->>'tool', v_extra, v_uid, 'pending_new', 1, p_msg, p_who);
      v_results := v_results || jsonb_build_object('seq', op->'seq', 'uid', v_uid, 'jo', v_jo, 'mode', 'new');
    end if;
  end loop;
  return jsonb_build_object('ok', true, 'results', v_results, 'problems', v_probs);
end $fn$;

-- Undo of a Confirm: rows it created that are not in the tab yet are deleted at once, the others are marked for deletion from the tab.
create or replace function public.delivery_undo(p_msg text) returns jsonb
language plpgsql security definer set search_path = public as $fn$
declare n_del int; n_mark int;
begin
  with d as (delete from public.deliveries where save_msg_id = p_msg and sheet_state = 'pending_new' returning 1) select count(*) into n_del from d;
  with u as (update public.deliveries set sheet_state = 'pending_delete', sheet_dirty = null, rev = rev + 1, updated_at = now()
             where save_msg_id = p_msg and sheet_state in ('synced', 'pending_update') returning 1) select count(*) into n_mark from u;
  return jsonb_build_object('deleted', n_del, 'marked', n_mark);
end $fn$;

-- The timer reports what it wrote. Only rows unchanged since it read them are cleared.
create or replace function public.delivery_mark_synced(p_items jsonb) returns jsonb
language plpgsql security definer set search_path = public as $fn$
declare n_ok int; n_del int;
begin
  with u as (update public.deliveries d set sheet_state = 'synced', sheet_dirty = null, sheet_error = null, sheet_attempts = 0
             from jsonb_to_recordset(p_items) as x(uid text, rev int)
             where d.unique_id = x.uid and d.rev = x.rev and d.sheet_state in ('pending_new', 'pending_update') returning 1) select count(*) into n_ok from u;
  with r as (delete from public.deliveries d using jsonb_to_recordset(p_items) as x(uid text, rev int)
             where d.unique_id = x.uid and d.rev = x.rev and d.sheet_state = 'pending_delete' returning 1) select count(*) into n_del from r;
  return jsonb_build_object('synced', n_ok, 'removed', n_del);
end $fn$;

-- Whole-row save for the delivery.html form (new and update). Blank pictures keep the old ones, as the sheet code did.
create or replace function public.delivery_save_record(p_rec jsonb, p_who text) returns jsonb
language plpgsql security definer set search_path = public as $fn$
declare r public.deliveries; v_ins boolean; v_uid text;
begin
  r := jsonb_populate_record(null::public.deliveries, p_rec);
  insert into public.deliveries (jo_number, delivery_staff, comments, submitted_at, unique_id, media1, media2, media3, admin_comments, customer_name, service_type, payment_type,
      gcash_info, resolution_notes, transaction_date, gcash_trans_name, gcash_trans_amount, amount_mismatch_flag, date_anomaly_flag, old_receipt_flag, created_date, pos_amount,
      pos_name, delivered_no_request, tool_name, extra, legacy_row_key, sheet_state, rev, save_who)
    values (r.jo_number, r.delivery_staff, r.comments, r.submitted_at, r.unique_id, r.media1, r.media2, r.media3, r.admin_comments, r.customer_name, r.service_type, r.payment_type,
      r.gcash_info, r.resolution_notes, r.transaction_date, r.gcash_trans_name, r.gcash_trans_amount, r.amount_mismatch_flag, r.date_anomaly_flag, r.old_receipt_flag, r.created_date, r.pos_amount,
      r.pos_name, r.delivered_no_request, r.tool_name, coalesce(r.extra, '{}'::jsonb), r.unique_id, 'pending_new', 1, p_who)
  on conflict (legacy_row_key) do update set
      jo_number = excluded.jo_number, delivery_staff = excluded.delivery_staff, comments = excluded.comments, submitted_at = excluded.submitted_at,
      media1 = coalesce(excluded.media1, deliveries.media1), media2 = coalesce(excluded.media2, deliveries.media2), media3 = coalesce(excluded.media3, deliveries.media3),
      admin_comments = excluded.admin_comments, customer_name = excluded.customer_name, service_type = excluded.service_type, payment_type = excluded.payment_type,
      gcash_info = excluded.gcash_info, resolution_notes = excluded.resolution_notes, transaction_date = excluded.transaction_date, gcash_trans_name = excluded.gcash_trans_name,
      gcash_trans_amount = excluded.gcash_trans_amount, amount_mismatch_flag = excluded.amount_mismatch_flag, date_anomaly_flag = excluded.date_anomaly_flag,
      old_receipt_flag = excluded.old_receipt_flag, created_date = excluded.created_date, pos_amount = excluded.pos_amount, pos_name = excluded.pos_name,
      delivered_no_request = excluded.delivered_no_request, tool_name = excluded.tool_name, extra = coalesce(excluded.extra, '{}'::jsonb),
      sheet_state = case when deliveries.sheet_state = 'pending_new' then 'pending_new' else 'pending_update' end, sheet_dirty = null,
      rev = deliveries.rev + 1, updated_at = now(), save_who = p_who
  returning (xmax = 0), unique_id into v_ins, v_uid;
  return jsonb_build_object('inserted', v_ins, 'uid', v_uid);
end $fn$;

-- Which JO already holds this ref (other than the given own JOs)? Used by the early duplicate checks.
create or replace function public.delivery_ref_owner(p_ref text, p_own text[]) returns text
language sql stable security definer set search_path = public as $fn$
  select jo_number from public.deliveries
   where sheet_state <> 'pending_delete' and lower(btrim(gcash_info)) = lower(btrim(p_ref))
     and lower(btrim(regexp_replace(coalesce(jo_number, ''), '^#', ''))) <> all(coalesce(p_own, '{}'))
   order by id limit 1
$fn$;

revoke all on function public.delivery_apply_ops(text, text, jsonb), public.delivery_undo(text), public.delivery_mark_synced(jsonb),
  public.delivery_save_record(jsonb, text), public.delivery_ref_owner(text, text[]) from public, anon, authenticated;
grant execute on function public.delivery_apply_ops(text, text, jsonb), public.delivery_undo(text), public.delivery_mark_synced(jsonb),
  public.delivery_save_record(jsonb, text), public.delivery_ref_owner(text, text[]) to service_role;

-- ---------------------------------------------------------------------------------------------------------
-- Edits that are not a payment save: admin Edit delivery screen, Rescan, Reconcile (associate a ref to a JO).
-- Every change keeps who, when and the old values in delivery_edits. The timer then writes only the changed cells to the tab.
-- ---------------------------------------------------------------------------------------------------------
create table if not exists public.delivery_edits (
  id bigserial primary key,
  edited_at timestamptz not null default now(),
  uid text not null, jo text, who text, source text,
  old jsonb, new jsonb
);
create index if not exists delivery_edits_uid_idx on public.delivery_edits (uid);
alter table public.delivery_edits enable row level security;   -- no policies: service key only

create or replace function public.delivery_patch(p_uid text, p_patch jsonb, p_who text, p_source text, p_check_ref boolean default false) returns jsonb
language plpgsql security definer set search_path = public as $fn$
declare
  v_row public.deliveries%rowtype; r public.deliveries; k text; v_old jsonb := '{}'::jsonb; v_dirty text[] := '{}'; v_dup text; v_ref text; v_patch jsonb; v_raw text; v_extra jsonb;
  allowed text[] := array['jo_number','delivery_staff','comments','media1','media2','media3','admin_comments','customer_name','service_type','payment_type','gcash_info',
    'resolution_notes','transaction_date','gcash_trans_name','gcash_trans_amount','amount_mismatch_flag','date_anomaly_flag','old_receipt_flag','delivered_no_request'];
begin
  select * into v_row from public.deliveries where unique_id = p_uid and sheet_state <> 'pending_delete' for update;
  if not found then return jsonb_build_object('ok', false, 'error', 'notfound'); end if;
  v_raw := p_patch->>'raw_transaction_date';
  v_patch := p_patch - 'raw_transaction_date';
  for k in select jsonb_object_keys(v_patch) loop
    if k <> all(allowed) then return jsonb_build_object('ok', false, 'error', 'The column ' || k || ' cannot be edited.'); end if;
  end loop;
  v_ref := btrim(coalesce(v_patch->>'gcash_info', ''));
  if p_check_ref and v_patch ? 'gcash_info' and v_ref <> '' and lower(v_ref) not like 'noref%' and v_ref <> '000000' then
    perform pg_advisory_xact_lock(hashtext(lower(v_ref)));
    select jo_number into v_dup from public.deliveries
      where sheet_state <> 'pending_delete' and lower(btrim(gcash_info)) = lower(v_ref) and unique_id <> p_uid
        and lower(btrim(regexp_replace(coalesce(jo_number, ''), '^#', ''))) <> lower(btrim(regexp_replace(coalesce(v_row.jo_number, ''), '^#', ''))) order by id limit 1;
    if found then return jsonb_build_object('ok', false, 'error', 'dup', 'jor', v_dup); end if;
  end if;
  for k in select jsonb_object_keys(v_patch) loop
    v_old := v_old || jsonb_build_object(k, to_jsonb(v_row) -> k);
    v_dirty := v_dirty || k;
  end loop;
  r := jsonb_populate_record(v_row, v_patch);
  v_extra := coalesce(v_row.extra, '{}'::jsonb);
  if v_patch ? 'transaction_date' or v_raw is not null then
    v_extra := v_extra - 'raw_transaction_date';
    if r.transaction_date is null and btrim(coalesce(v_raw, '')) <> '' then v_extra := v_extra || jsonb_build_object('raw_transaction_date', btrim(v_raw)); end if;
    if not ('transaction_date' = any(v_dirty)) then v_dirty := v_dirty || 'transaction_date'; end if;
    v_old := v_old || jsonb_build_object('transaction_date', to_jsonb(v_row) -> 'transaction_date', 'raw_transaction_date', v_row.extra -> 'raw_transaction_date');
  end if;
  update public.deliveries set
    jo_number = r.jo_number, delivery_staff = r.delivery_staff, comments = r.comments, media1 = r.media1, media2 = r.media2, media3 = r.media3,
    admin_comments = r.admin_comments, customer_name = r.customer_name, service_type = r.service_type, payment_type = r.payment_type, gcash_info = r.gcash_info,
    resolution_notes = r.resolution_notes, transaction_date = r.transaction_date, gcash_trans_name = r.gcash_trans_name, gcash_trans_amount = r.gcash_trans_amount,
    amount_mismatch_flag = r.amount_mismatch_flag, date_anomaly_flag = r.date_anomaly_flag, old_receipt_flag = r.old_receipt_flag, delivered_no_request = r.delivered_no_request,
    extra = v_extra, rev = rev + 1, updated_at = now(), save_who = p_who,
    sheet_state = case when sheet_state = 'pending_new' then 'pending_new' else 'pending_update' end,
    sheet_dirty = case when sheet_state = 'pending_new' or (sheet_state = 'pending_update' and sheet_dirty is null) then sheet_dirty
                       else array(select distinct unnest(coalesce(sheet_dirty, '{}') || v_dirty)) end
    where unique_id = p_uid;
  insert into public.delivery_edits (uid, jo, who, source, old, new) values (p_uid, v_row.jo_number, p_who, p_source, v_old, p_patch);
  return jsonb_build_object('ok', true, 'uid', p_uid, 'jo', v_row.jo_number);
end $fn$;

-- Reconcile: give a ref to the JO's first Delivery row, only when that row has no ref yet (or the same one). JO is matched on its digits, like handleGcashAssociation did.
create or replace function public.delivery_associate(p_ref text, p_jo text, p_who text) returns jsonb
language plpgsql security definer set search_path = public as $fn$
declare v_row public.deliveries%rowtype; v_digits text := regexp_replace(coalesce(p_jo, ''), '[^0-9]', '', 'g'); v_e text; v_ref text := btrim(coalesce(p_ref, ''));
begin
  if v_digits = '' or v_ref = '' then return jsonb_build_object('ok', false, 'error', 'missing'); end if;
  select * into v_row from public.deliveries where regexp_replace(coalesce(jo_number, ''), '[^0-9]', '', 'g') = v_digits and sheet_state <> 'pending_delete' order by id limit 1 for update;
  if not found then return jsonb_build_object('ok', false, 'error', 'notfound'); end if;
  v_e := btrim(coalesce(v_row.gcash_info, ''));
  if not (v_e = '' or v_e = '000000' or v_e = v_ref) then return jsonb_build_object('ok', false, 'error', 'conflict', 'existing', v_e); end if;
  if v_e <> v_ref then
    update public.deliveries set gcash_info = v_ref, rev = rev + 1, updated_at = now(), save_who = p_who,
      sheet_state = case when sheet_state = 'pending_new' then 'pending_new' else 'pending_update' end,
      sheet_dirty = case when sheet_state = 'pending_new' or (sheet_state = 'pending_update' and sheet_dirty is null) then sheet_dirty
                         else array(select distinct unnest(coalesce(sheet_dirty, '{}') || array['gcash_info'])) end
      where id = v_row.id;
    insert into public.delivery_edits (uid, jo, who, source, old, new) values (v_row.unique_id, v_row.jo_number, p_who, 'reconcile', jsonb_build_object('gcash_info', v_row.gcash_info), jsonb_build_object('gcash_info', v_ref));
  end if;
  return jsonb_build_object('ok', true, 'uid', v_row.unique_id);
end $fn$;

revoke all on function public.delivery_patch(text, jsonb, text, text, boolean), public.delivery_associate(text, text, text) from public, anon, authenticated;
grant execute on function public.delivery_patch(text, jsonb, text, text, boolean), public.delivery_associate(text, text, text) to service_role;
