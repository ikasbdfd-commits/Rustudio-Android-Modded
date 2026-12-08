-- RuStudio MCP relay storage (Supabase / Postgres).
--
-- The table is closed to every API role; the relay reaches it only through
-- the three functions below, which check a server-side secret (only its
-- SHA-256 is stored here). Rows hold an id that is SHA-256 of the connect
-- code and AES-256-GCM ciphertext keyed by that code (api/_lib.js).
--
-- Setup:
--   1. Generate a long random secret and put it in the Vercel project as
--      RELAY_DB_SECRET (with SUPABASE_URL and SUPABASE_KEY = publishable key).
--   2. Replace <SHA256_OF_RELAY_DB_SECRET> below with its lowercase hex
--      SHA-256 and run this migration. Never commit the secret itself.

create schema if not exists relay;
revoke all on schema relay from public;

create table relay.routes (
  id text primary key check (id ~ '^[0-9a-f]{64}$'),
  iv text not null check (length(iv) <= 64),
  ct text not null check (length(ct) <= 8192),
  deleted boolean not null default false,
  updated_at timestamptz not null default now()
);
create index routes_updated_at_idx on relay.routes (updated_at);

create table relay.config (
  k text primary key,
  v text not null
);

alter table relay.routes enable row level security;
alter table relay.config enable row level security;
revoke all on all tables in schema relay from public, anon, authenticated;

insert into relay.config (k, v) values ('secret_sha256', '<SHA256_OF_RELAY_DB_SECRET>');

create or replace function relay.authorized(p_secret text)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from relay.config
    where k = 'secret_sha256'
      and v = encode(sha256(convert_to(coalesce(p_secret, ''), 'UTF8')), 'hex')
  );
$$;
revoke all on function relay.authorized(text) from public, anon, authenticated;

create or replace function public.relay_put(p_secret text, p_id text, p_iv text, p_ct text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if not relay.authorized(p_secret) then
    raise exception 'forbidden' using errcode = '42501';
  end if;
  insert into relay.routes (id, iv, ct, deleted, updated_at)
  values (p_id, p_iv, p_ct, false, now())
  on conflict (id) do update
    set iv = excluded.iv, ct = excluded.ct, deleted = false, updated_at = now();
  -- Routes of apps not seen for two weeks (they re-register every 30 min).
  delete from relay.routes where updated_at < now() - interval '14 days';
end;
$$;

create or replace function public.relay_get(p_secret text, p_id text)
returns table (iv text, ct text, updated_at timestamptz)
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if not relay.authorized(p_secret) then
    raise exception 'forbidden' using errcode = '42501';
  end if;
  return query
    select r.iv, r.ct, r.updated_at from relay.routes r
    where r.id = p_id and not r.deleted;
end;
$$;

create or replace function public.relay_delete(p_secret text, p_id text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if not relay.authorized(p_secret) then
    raise exception 'forbidden' using errcode = '42501';
  end if;
  update relay.routes set deleted = true, iv = '', ct = '', updated_at = now() where id = p_id;
end;
$$;

revoke all on function public.relay_put(text, text, text, text) from public, authenticated;
revoke all on function public.relay_get(text, text) from public, authenticated;
revoke all on function public.relay_delete(text, text) from public, authenticated;
grant execute on function public.relay_put(text, text, text, text) to anon, service_role;
grant execute on function public.relay_get(text, text) to anon, service_role;
grant execute on function public.relay_delete(text, text) to anon, service_role;
