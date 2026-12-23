-- =====================================================================
-- Migration 0002 — transactional cloud sync (save_books / clear_books)
-- ---------------------------------------------------------------------
-- STATUS: objects exist on the live Supabase project and deny anon
-- (verified Dec 23, 2026 by anonymous probe: books_versions +
-- save_books/clear_books present, permission-denied for anon, not
-- missing; the probe cannot prove the live SQL matches this file
-- exactly). The
-- client still detects missing functions and falls back to the
-- flagged legacy replace-per-table path if they ever vanish
-- (lib/cloud.ts: cloudUsedLegacyFallback()). Re-running this file
-- is idempotent; any schema change needs owner approval first.
--
-- WHAT IT DOES
--   * books_versions: one row per user x profile, optimistic-
--     concurrency version for the books.
--   * books_backups: ONE snapshot per user x profile — the payload of
--     the version that the most recent save_books replaced, so a bad
--     save can be undone by re-saving the backup payload. Free tier:
--     a single JSONB row per profile, overwritten each save.
--     clear_books DELETES the backup too: "clear all data" must not
--     secretly retain the books.
--   * save_books(p_profile, p_payload, p_expected_version,
--     p_expected_user_id): atomically replaces profiles + the 12
--     child tables in ONE transaction. Advisory xact lock per
--     user+profile serialises concurrent saves. p_expected_user_id
--     MUST equal auth.uid() (asserted, SQLSTATE 42501 otherwise) so
--     books loaded under one account can never be written into a
--     session that has since switched to another account.
--     p_expected_version must match the current version; a NULL
--     expectation is accepted ONLY when no profile/books (and no
--     books_versions row) exist yet for this user+profile — i.e. the
--     very first save. Existing-but-unversioned books are version 0
--     and must be saved with p_expected_version = 0. Any other
--     mismatch is rejected with 'books_version_conflict' (SQLSTATE
--     40001) and nothing changes. Returns the new version.
--   * clear_books(p_profile, p_expected_version,
--     p_expected_user_id): same expected-user + lock/version
--     discipline (null version only when nothing exists at all);
--     deletes profiles + 12 child tables + the backup, bumps the
--     version (so a stale tab's next save conflicts instead of
--     resurrecting cleared books). Returns the new version.
--   * books_snapshot(p_profile): current books of auth.uid() as a
--     save_books-shaped payload (used for the backup; also handy for
--     a future "restore last version" button).
--
-- SECURITY
--   * SECURITY INVOKER (explicit): row-level security applies exactly
--     as for direct table access. No definer rights anywhere.
--   * user_id is FORCED to auth.uid() inside the functions; the
--     payload carries no user_id/profile_key and any such keys in row
--     objects are ignored. A client cannot write another user's rows.
--     p_expected_user_id is an ASSERTION only (must equal
--     auth.uid()); it never selects whose rows are written.
--   * search_path is pinned to `public` only (no pg_temp), so a
--     caller-created temp object can never shadow a real table or
--     function inside these functions.
--   * p_profile is checked against ('company','personal').
--   * Payload shape/counts are validated before any write; table
--     CHECK / NOT NULL / PK constraints remain the final guard, and
--     any failure rolls the whole transaction back (no mixed tables).
--   * Execute is granted to `authenticated` only (revoked from
--     public/anon). New tables get own-rows RLS + grants to
--     `authenticated` only.
--
-- PAYLOAD SHAPE (built by lib/cloud.ts buildBooksPayload)
--   { "details": {...},
--     "customers": [{"id","name","email","phone","address"}, ...],
--     "vendors": [...], "products": [...], "accounts": [...],
--     "employees": [{"id","name","email","role","type","salary",
--                    "hourly_rate","hours"}, ...],
--     "invoices": [{"id","number","customer_id","date","due_date",
--                   "lines","subtotal","hst","total","status","source"}],
--     "bills": [{"id","number","vendor_id","date","due_date",
--                "description","subtotal","hst","total","status",
--                "expense_account","source"}],
--     "expenses": [...], "transactions": [...],
--     "pay_runs": [{"id","period","date","status","stubs","gross","net"}],
--     "ledger_entries": [...],
--     "attachments": [{"id","owner_type","owner_id","name",
--                      "storage_path","size_bytes","added_at","ocr_text"}] }
--   Attachment files stay in Storage; only storage_path is kept.
--
-- APPLY (after owner approval): paste into Supabase Dashboard ->
-- SQL Editor and run once (idempotent), or `supabase db push`.
-- VERIFY afterwards:
--   select proname, prosecdef from pg_proc
--    where proname in ('save_books','clear_books','books_snapshot');
--   -- expect 3 rows, prosecdef = false for all (invoker).
--   select count(*) from public.books_versions;  -- grows per profile saved
--   -- then sign in, edit a record, and confirm the app shows
--   -- "Synced to your account" with no legacy-fallback notice.
-- SEQUENCING: apply together with (or after) the client that sends
-- p_expected_user_id. An older client omitting it gets a 42501
-- assertion failure (fail-closed, changes kept in its browser) —
-- never a silent legacy fallback.
-- ROLLBACK (only if needed): drop the three functions and the two new
-- tables; the client automatically returns to the flagged legacy path.
-- Books data itself is untouched by rollback.
-- =====================================================================

-- ---------- books_versions (optimistic concurrency) ----------
create table if not exists public.books_versions (
  user_id uuid not null references auth.users (id) on delete cascade,
  profile_key text not null check (profile_key in ('company', 'personal')),
  version bigint not null default 0 check (version >= 0),
  updated_at timestamptz not null default now(),
  primary key (user_id, profile_key)
);

-- ---------- books_backups (last replaced version, 1 per profile) ----------
create table if not exists public.books_backups (
  user_id uuid not null references auth.users (id) on delete cascade,
  profile_key text not null check (profile_key in ('company', 'personal')),
  version bigint not null check (version >= 0),
  payload jsonb not null,
  saved_at timestamptz not null default now(),
  primary key (user_id, profile_key)
);

alter table public.books_versions enable row level security;
alter table public.books_backups enable row level security;

do $$
declare
  t text;
begin
  foreach t in array array['books_versions', 'books_backups'] loop
    execute format('drop policy if exists "own rows select" on public.%I', t);
    execute format('drop policy if exists "own rows insert" on public.%I', t);
    execute format('drop policy if exists "own rows update" on public.%I', t);
    execute format('drop policy if exists "own rows delete" on public.%I', t);
    execute format(
      'create policy "own rows select" on public.%I for select using (auth.uid() = user_id)', t);
    execute format(
      'create policy "own rows insert" on public.%I for insert with check (auth.uid() = user_id)', t);
    execute format(
      'create policy "own rows update" on public.%I for update using (auth.uid() = user_id) with check (auth.uid() = user_id)', t);
    execute format(
      'create policy "own rows delete" on public.%I for delete using (auth.uid() = user_id)', t);
  end loop;
end $$;

revoke all on table public.books_versions, public.books_backups from public, anon;
grant select, insert, update, delete
  on table public.books_versions, public.books_backups
  to authenticated;

-- ---------- books_snapshot: own current books as a payload ----------
create or replace function public.books_snapshot(p_profile text)
returns jsonb
language sql
security invoker
set search_path = public
as $$
  select jsonb_build_object(
    'details', coalesce(
      (select p.details from public.profiles p
        where p.user_id = auth.uid() and p.profile_key = p_profile),
      '{}'::jsonb),
    'customers', coalesce((select jsonb_agg(to_jsonb(t) - 'user_id' - 'profile_key' order by t.id)
      from public.customers t where t.user_id = auth.uid() and t.profile_key = p_profile), '[]'::jsonb),
    'vendors', coalesce((select jsonb_agg(to_jsonb(t) - 'user_id' - 'profile_key' order by t.id)
      from public.vendors t where t.user_id = auth.uid() and t.profile_key = p_profile), '[]'::jsonb),
    'products', coalesce((select jsonb_agg(to_jsonb(t) - 'user_id' - 'profile_key' order by t.id)
      from public.products t where t.user_id = auth.uid() and t.profile_key = p_profile), '[]'::jsonb),
    'accounts', coalesce((select jsonb_agg(to_jsonb(t) - 'user_id' - 'profile_key' order by t.id)
      from public.accounts t where t.user_id = auth.uid() and t.profile_key = p_profile), '[]'::jsonb),
    'employees', coalesce((select jsonb_agg(to_jsonb(t) - 'user_id' - 'profile_key' order by t.id)
      from public.employees t where t.user_id = auth.uid() and t.profile_key = p_profile), '[]'::jsonb),
    'invoices', coalesce((select jsonb_agg(to_jsonb(t) - 'user_id' - 'profile_key' order by t.id)
      from public.invoices t where t.user_id = auth.uid() and t.profile_key = p_profile), '[]'::jsonb),
    'bills', coalesce((select jsonb_agg(to_jsonb(t) - 'user_id' - 'profile_key' order by t.id)
      from public.bills t where t.user_id = auth.uid() and t.profile_key = p_profile), '[]'::jsonb),
    'expenses', coalesce((select jsonb_agg(to_jsonb(t) - 'user_id' - 'profile_key' order by t.id)
      from public.expenses t where t.user_id = auth.uid() and t.profile_key = p_profile), '[]'::jsonb),
    'transactions', coalesce((select jsonb_agg(to_jsonb(t) - 'user_id' - 'profile_key' order by t.id)
      from public.transactions t where t.user_id = auth.uid() and t.profile_key = p_profile), '[]'::jsonb),
    'pay_runs', coalesce((select jsonb_agg(to_jsonb(t) - 'user_id' - 'profile_key' order by t.id)
      from public.pay_runs t where t.user_id = auth.uid() and t.profile_key = p_profile), '[]'::jsonb),
    'ledger_entries', coalesce((select jsonb_agg(to_jsonb(t) - 'user_id' - 'profile_key' order by t.date, t.id)
      from public.ledger_entries t where t.user_id = auth.uid() and t.profile_key = p_profile), '[]'::jsonb),
    'attachments', coalesce((select jsonb_agg(to_jsonb(t) - 'user_id' - 'profile_key' order by t.id)
      from public.attachments t where t.user_id = auth.uid() and t.profile_key = p_profile), '[]'::jsonb)
  );
$$;

-- ---------- save_books: atomic replace, version-checked ----------
-- Drop the pre-assertion overload so PostgREST can never route a
-- call to a version without the expected-user assert.
drop function if exists public.save_books(text, jsonb, bigint);
create or replace function public.save_books(
  p_profile text,
  p_payload jsonb,
  p_expected_version bigint default null,
  p_expected_user_id uuid default null
)
returns bigint
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_current bigint;
  v_version_exists boolean;
  v_has_books boolean;
  v_key text;
  v_count bigint;
  v_total bigint := 0;
  v_child_keys constant text[] := array[
    'customers', 'vendors', 'products', 'accounts', 'employees',
    'invoices', 'bills', 'expenses', 'transactions', 'pay_runs',
    'ledger_entries', 'attachments'
  ];
begin
  if v_uid is null then
    raise exception 'save_books: not authenticated' using errcode = '42501';
  end if;
  -- Expected-user assert: the books were loaded under
  -- p_expected_user_id; if this session is now a different account,
  -- refuse rather than write them into the wrong account.
  if p_expected_user_id is null or p_expected_user_id <> v_uid then
    raise exception 'save_books: expected user does not match authenticated user'
      using errcode = '42501';
  end if;
  if p_profile is null or p_profile not in ('company', 'personal') then
    raise exception 'save_books: invalid profile %', p_profile using errcode = '22023';
  end if;

  -- Validate payload shape/counts before touching anything.
  if p_payload is null or jsonb_typeof(p_payload) <> 'object' then
    raise exception 'save_books: payload must be a JSON object' using errcode = '22023';
  end if;
  if jsonb_typeof(p_payload -> 'details') is distinct from 'object' then
    raise exception 'save_books: payload.details must be an object' using errcode = '22023';
  end if;
  if pg_column_size(p_payload) > 10485760 then
    raise exception 'save_books: payload too large' using errcode = '22023';
  end if;
  foreach v_key in array v_child_keys loop
    if jsonb_typeof(p_payload -> v_key) is distinct from 'array' then
      raise exception 'save_books: payload.% must be an array', v_key using errcode = '22023';
    end if;
    v_count := jsonb_array_length(p_payload -> v_key);
    if v_count > 20000 then
      raise exception 'save_books: payload.% has too many rows (%)', v_key, v_count
        using errcode = '22023';
    end if;
    v_total := v_total + v_count;
    if exists (
      select 1 from jsonb_array_elements(p_payload -> v_key) as e
      where jsonb_typeof(e) <> 'object' or coalesce(e ->> 'id', '') = ''
    ) then
      raise exception 'save_books: every payload.% row needs a non-empty id', v_key
        using errcode = '22023';
    end if;
    if (select count(distinct e ->> 'id')
          from jsonb_array_elements(p_payload -> v_key) as e) <> v_count then
      raise exception 'save_books: duplicate ids in payload.%', v_key using errcode = '22023';
    end if;
  end loop;
  if v_total > 60000 then
    raise exception 'save_books: payload has too many rows in total (%)', v_total
      using errcode = '22023';
  end if;

  -- Serialise saves for this user+profile for the whole transaction.
  perform pg_advisory_xact_lock(hashtextextended(v_uid::text || ':' || p_profile, 0));

  select bv.version into v_current
    from public.books_versions bv
   where bv.user_id = v_uid and bv.profile_key = p_profile
   for update;
  v_version_exists := found;
  if not v_version_exists then
    v_current := 0;
  end if;

  v_has_books :=
    exists (select 1 from public.profiles       t where t.user_id = v_uid and t.profile_key = p_profile)
    or exists (select 1 from public.customers      t where t.user_id = v_uid and t.profile_key = p_profile)
    or exists (select 1 from public.vendors        t where t.user_id = v_uid and t.profile_key = p_profile)
    or exists (select 1 from public.products       t where t.user_id = v_uid and t.profile_key = p_profile)
    or exists (select 1 from public.accounts       t where t.user_id = v_uid and t.profile_key = p_profile)
    or exists (select 1 from public.employees      t where t.user_id = v_uid and t.profile_key = p_profile)
    or exists (select 1 from public.invoices       t where t.user_id = v_uid and t.profile_key = p_profile)
    or exists (select 1 from public.bills          t where t.user_id = v_uid and t.profile_key = p_profile)
    or exists (select 1 from public.expenses       t where t.user_id = v_uid and t.profile_key = p_profile)
    or exists (select 1 from public.transactions   t where t.user_id = v_uid and t.profile_key = p_profile)
    or exists (select 1 from public.pay_runs       t where t.user_id = v_uid and t.profile_key = p_profile)
    or exists (select 1 from public.ledger_entries t where t.user_id = v_uid and t.profile_key = p_profile)
    or exists (select 1 from public.attachments    t where t.user_id = v_uid and t.profile_key = p_profile);

  -- Null expectation = "I believe nothing exists yet". That is only
  -- true for a genuinely fresh profile: if profile/books exist, or
  -- a version row exists (e.g. books were cleared, bumping the
  -- version), a null expectation is a stale tab and must conflict
  -- instead of overwriting/resurrecting. Existing unversioned books
  -- are version 0 and must send p_expected_version = 0.
  if p_expected_version is null then
    if v_has_books or v_version_exists then
      raise exception 'books_version_conflict: expected version required, current %',
        v_current using errcode = '40001';
    end if;
  elsif p_expected_version <> v_current then
    raise exception 'books_version_conflict: expected %, current %',
      p_expected_version, v_current using errcode = '40001';
  end if;

  insert into public.books_versions (user_id, profile_key, version)
  values (v_uid, p_profile, 0)
  on conflict (user_id, profile_key) do nothing;

  -- Backup snapshot of the version being replaced (1 per profile).
  if exists (select 1 from public.profiles p
              where p.user_id = v_uid and p.profile_key = p_profile) then
    insert into public.books_backups (user_id, profile_key, version, payload, saved_at)
    values (v_uid, p_profile, v_current, public.books_snapshot(p_profile), now())
    on conflict (user_id, profile_key) do update
      set version = excluded.version,
          payload = excluded.payload,
          saved_at = excluded.saved_at;
  end if;

  -- Replace profiles + the 12 child tables. user_id is forced to
  -- auth.uid() and profile_key to p_profile on every row.
  insert into public.profiles (user_id, profile_key, details, updated_at)
  values (v_uid, p_profile, p_payload -> 'details', now())
  on conflict (user_id, profile_key) do update
    set details = excluded.details, updated_at = excluded.updated_at;

  delete from public.attachments    where user_id = v_uid and profile_key = p_profile;
  delete from public.ledger_entries where user_id = v_uid and profile_key = p_profile;
  delete from public.pay_runs       where user_id = v_uid and profile_key = p_profile;
  delete from public.transactions   where user_id = v_uid and profile_key = p_profile;
  delete from public.expenses       where user_id = v_uid and profile_key = p_profile;
  delete from public.bills          where user_id = v_uid and profile_key = p_profile;
  delete from public.invoices       where user_id = v_uid and profile_key = p_profile;
  delete from public.employees      where user_id = v_uid and profile_key = p_profile;
  delete from public.accounts       where user_id = v_uid and profile_key = p_profile;
  delete from public.products       where user_id = v_uid and profile_key = p_profile;
  delete from public.vendors        where user_id = v_uid and profile_key = p_profile;
  delete from public.customers      where user_id = v_uid and profile_key = p_profile;

  insert into public.customers (user_id, profile_key, id, name, email, phone, address)
  select v_uid, p_profile, r.id, r.name, r.email, r.phone, r.address
    from jsonb_populate_recordset(null::public.customers, p_payload -> 'customers') as r;

  insert into public.vendors (user_id, profile_key, id, name, email, phone, category)
  select v_uid, p_profile, r.id, r.name, r.email, r.phone, r.category
    from jsonb_populate_recordset(null::public.vendors, p_payload -> 'vendors') as r;

  insert into public.products (user_id, profile_key, id, name, description, price, taxable)
  select v_uid, p_profile, r.id, r.name, r.description, r.price, r.taxable
    from jsonb_populate_recordset(null::public.products, p_payload -> 'products') as r;

  insert into public.accounts (user_id, profile_key, id, code, name, type)
  select v_uid, p_profile, r.id, r.code, r.name, r.type
    from jsonb_populate_recordset(null::public.accounts, p_payload -> 'accounts') as r;

  insert into public.employees (user_id, profile_key, id, name, email, role, type, salary, hourly_rate, hours)
  select v_uid, p_profile, r.id, r.name, r.email, r.role, r.type, r.salary, r.hourly_rate, r.hours
    from jsonb_populate_recordset(null::public.employees, p_payload -> 'employees') as r;

  insert into public.invoices (user_id, profile_key, id, number, customer_id, date, due_date,
                               lines, subtotal, hst, total, status, source)
  select v_uid, p_profile, r.id, r.number, r.customer_id, r.date, r.due_date,
         r.lines, r.subtotal, r.hst, r.total, r.status, r.source
    from jsonb_populate_recordset(null::public.invoices, p_payload -> 'invoices') as r;

  insert into public.bills (user_id, profile_key, id, number, vendor_id, date, due_date,
                            description, subtotal, hst, total, status, expense_account, source)
  select v_uid, p_profile, r.id, r.number, r.vendor_id, r.date, r.due_date,
         r.description, r.subtotal, r.hst, r.total, r.status, r.expense_account, r.source
    from jsonb_populate_recordset(null::public.bills, p_payload -> 'bills') as r;

  insert into public.expenses (user_id, profile_key, id, date, description, category, amount, account)
  select v_uid, p_profile, r.id, r.date, r.description, r.category, r.amount, r.account
    from jsonb_populate_recordset(null::public.expenses, p_payload -> 'expenses') as r;

  insert into public.transactions (user_id, profile_key, id, date, account, description,
                                   amount, kind, category, source)
  select v_uid, p_profile, r.id, r.date, r.account, r.description,
         r.amount, r.kind, r.category, r.source
    from jsonb_populate_recordset(null::public.transactions, p_payload -> 'transactions') as r;

  insert into public.pay_runs (user_id, profile_key, id, period, date, status, stubs, gross, net)
  select v_uid, p_profile, r.id, r.period, r.date, r.status, r.stubs, r.gross, r.net
    from jsonb_populate_recordset(null::public.pay_runs, p_payload -> 'pay_runs') as r;

  insert into public.ledger_entries (user_id, profile_key, id, date, description, account,
                                     debit, credit, ref)
  select v_uid, p_profile, r.id, r.date, r.description, r.account,
         r.debit, r.credit, r.ref
    from jsonb_populate_recordset(null::public.ledger_entries, p_payload -> 'ledger_entries') as r;

  insert into public.attachments (user_id, profile_key, id, owner_type, owner_id, name,
                                  storage_path, size_bytes, added_at, ocr_text)
  select v_uid, p_profile, r.id, r.owner_type, r.owner_id, r.name,
         r.storage_path, r.size_bytes, r.added_at, r.ocr_text
    from jsonb_populate_recordset(null::public.attachments, p_payload -> 'attachments') as r;

  update public.books_versions
     set version = v_current + 1, updated_at = now()
   where user_id = v_uid and profile_key = p_profile;

  return v_current + 1;
end;
$$;

-- ---------- clear_books: atomic delete, version-checked ----------
drop function if exists public.clear_books(text, bigint);
create or replace function public.clear_books(
  p_profile text,
  p_expected_version bigint default null,
  p_expected_user_id uuid default null
)
returns bigint
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_current bigint;
  v_version_exists boolean;
  v_has_books boolean;
begin
  if v_uid is null then
    raise exception 'clear_books: not authenticated' using errcode = '42501';
  end if;
  if p_expected_user_id is null or p_expected_user_id <> v_uid then
    raise exception 'clear_books: expected user does not match authenticated user'
      using errcode = '42501';
  end if;
  if p_profile is null or p_profile not in ('company', 'personal') then
    raise exception 'clear_books: invalid profile %', p_profile using errcode = '22023';
  end if;

  perform pg_advisory_xact_lock(hashtextextended(v_uid::text || ':' || p_profile, 0));

  select bv.version into v_current
    from public.books_versions bv
   where bv.user_id = v_uid and bv.profile_key = p_profile
   for update;
  v_version_exists := found;
  if not v_version_exists then
    v_current := 0;
  end if;

  v_has_books :=
    exists (select 1 from public.profiles       t where t.user_id = v_uid and t.profile_key = p_profile)
    or exists (select 1 from public.customers      t where t.user_id = v_uid and t.profile_key = p_profile)
    or exists (select 1 from public.vendors        t where t.user_id = v_uid and t.profile_key = p_profile)
    or exists (select 1 from public.products       t where t.user_id = v_uid and t.profile_key = p_profile)
    or exists (select 1 from public.accounts       t where t.user_id = v_uid and t.profile_key = p_profile)
    or exists (select 1 from public.employees      t where t.user_id = v_uid and t.profile_key = p_profile)
    or exists (select 1 from public.invoices       t where t.user_id = v_uid and t.profile_key = p_profile)
    or exists (select 1 from public.bills          t where t.user_id = v_uid and t.profile_key = p_profile)
    or exists (select 1 from public.expenses       t where t.user_id = v_uid and t.profile_key = p_profile)
    or exists (select 1 from public.transactions   t where t.user_id = v_uid and t.profile_key = p_profile)
    or exists (select 1 from public.pay_runs       t where t.user_id = v_uid and t.profile_key = p_profile)
    or exists (select 1 from public.ledger_entries t where t.user_id = v_uid and t.profile_key = p_profile)
    or exists (select 1 from public.attachments    t where t.user_id = v_uid and t.profile_key = p_profile);

  -- Null expectation = "I believe nothing exists yet". That is only
  -- true for a genuinely fresh profile: if profile/books exist, or
  -- a version row exists (e.g. books were cleared, bumping the
  -- version), a null expectation is a stale tab and must conflict
  -- instead of overwriting/resurrecting. Existing unversioned books
  -- are version 0 and must send p_expected_version = 0.
  if p_expected_version is null then
    if v_has_books or v_version_exists then
      raise exception 'books_version_conflict: expected version required, current %',
        v_current using errcode = '40001';
    end if;
  elsif p_expected_version <> v_current then
    raise exception 'books_version_conflict: expected %, current %',
      p_expected_version, v_current using errcode = '40001';
  end if;

  insert into public.books_versions (user_id, profile_key, version)
  values (v_uid, p_profile, 0)
  on conflict (user_id, profile_key) do nothing;

  delete from public.attachments    where user_id = v_uid and profile_key = p_profile;
  delete from public.ledger_entries where user_id = v_uid and profile_key = p_profile;
  delete from public.pay_runs       where user_id = v_uid and profile_key = p_profile;
  delete from public.transactions   where user_id = v_uid and profile_key = p_profile;
  delete from public.expenses       where user_id = v_uid and profile_key = p_profile;
  delete from public.bills          where user_id = v_uid and profile_key = p_profile;
  delete from public.invoices       where user_id = v_uid and profile_key = p_profile;
  delete from public.employees      where user_id = v_uid and profile_key = p_profile;
  delete from public.accounts       where user_id = v_uid and profile_key = p_profile;
  delete from public.products       where user_id = v_uid and profile_key = p_profile;
  delete from public.vendors        where user_id = v_uid and profile_key = p_profile;
  delete from public.customers      where user_id = v_uid and profile_key = p_profile;
  delete from public.profiles       where user_id = v_uid and profile_key = p_profile;
  -- Clear means clear: the backup snapshot goes too.
  delete from public.books_backups  where user_id = v_uid and profile_key = p_profile;

  update public.books_versions
     set version = v_current + 1, updated_at = now()
   where user_id = v_uid and profile_key = p_profile;

  return v_current + 1;
end;
$$;

revoke all on function public.books_snapshot(text) from public, anon;
revoke all on function public.save_books(text, jsonb, bigint, uuid) from public, anon;
revoke all on function public.clear_books(text, bigint, uuid) from public, anon;
grant execute on function public.books_snapshot(text) to authenticated;
grant execute on function public.save_books(text, jsonb, bigint, uuid) to authenticated;
grant execute on function public.clear_books(text, bigint, uuid) to authenticated;

-- Make PostgREST pick up the new/changed functions immediately
-- instead of serving PGRST202 from a stale schema cache.
notify pgrst, 'reload schema';
