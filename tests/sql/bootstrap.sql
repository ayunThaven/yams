-- Disposable PostgreSQL 17 only. Emulate the Supabase objects referenced by main.
create role anon;
create role authenticated;
create role service_role bypassrls;
create role public_probe;
create schema auth;
create table auth.users(id uuid primary key, email text, raw_user_meta_data jsonb, created_at timestamptz);
create function auth.uid() returns uuid language sql as 'select null::uuid';
create schema storage;
create table storage.buckets(id text primary key, name text, public boolean, file_size_limit bigint, allowed_mime_types text[]);
alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
alter default privileges in schema public grant all on sequences to anon, authenticated, service_role;
alter default privileges in schema public grant all on functions to anon, authenticated, service_role;
