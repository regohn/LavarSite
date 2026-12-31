-- Delivery Chat saves land here first; the Apps Script timer piSbCopyToSheet copies them into the Delivery tab in batches.
create table if not exists public.delivery_chat_saves (
  uid          text primary key,                     -- <upload MsgID>:<seq>
  msg_id       text not null,
  seq          int  not null default 0,
  kind         text not null check (kind in ('pay','attach')),
  jo           text not null,
  jos          text,
  ref          text,
  ref_lc       text,                                 -- lower(trim(ref)), used for the duplicate check
  amount       numeric,
  payment_type text,
  no_pay       boolean not null default false,
  who          text,
  vals         jsonb not null,                       -- what the timer needs to write the Delivery row
  status       text not null default 'waiting' check (status in ('waiting','copying','copied','failed','undone')),
  attempts     int  not null default 0,
  claimed_at   timestamptz,
  sheet_row    int,
  delivery_uid text,
  error        text,
  created_at   timestamptz not null default now(),
  copied_at    timestamptz
);
create index if not exists delivery_chat_saves_status_idx on public.delivery_chat_saves (status);
create index if not exists delivery_chat_saves_msg_idx on public.delivery_chat_saves (msg_id);
create index if not exists delivery_chat_saves_jo_idx on public.delivery_chat_saves (jo);
-- the same real ref cannot be waiting twice (the sheet itself is the check once a row is copied)
create unique index if not exists delivery_chat_saves_ref_waiting_uq on public.delivery_chat_saves (ref_lc)
  where kind = 'pay' and no_pay = false and status in ('waiting','copying') and ref_lc is not null and ref_lc not like 'noref%' and ref_lc <> '000000';
alter table public.delivery_chat_saves enable row level security;   -- no policies: only the service key (Apps Script) can read or write
