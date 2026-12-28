-- ============================================================================
-- Supabase Schema Migration — Developer Web Portal & Multi-Tenant API Keys
-- Dự án: Code Documentation Generator (Nhóm 2.1)
-- Chạy file này trong Supabase SQL Editor (an toàn khi chạy lại nhiều lần - idempotent)
-- ============================================================================

create extension if not exists pgcrypto;

-- 1. Bảng hồ sơ người dùng Portal (gắn 1-1 với Supabase Auth `auth.users`)
create table if not exists public.portal_profiles (
  user_id uuid primary key references auth.users(id) on delete cascade,
  email text not null unique,
  full_name text not null default '',
  role text not null default 'viewer' check (role in ('admin', 'developer', 'viewer')),
  is_active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- Đảm bảo mặc định cột role là `viewer` ngay cả khi chạy lại migration trên bảng đã tồn tại
alter table public.portal_profiles alter column role set default 'viewer';

create index if not exists idx_portal_profiles_role on public.portal_profiles (role);

-- Tự động tạo profile `viewer` (least privilege — chờ Admin nâng lên `developer`) khi có user mới đăng ký qua Supabase Auth
create or replace function public.handle_new_portal_user()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  insert into public.portal_profiles (user_id, email, full_name, role)
  values (
    new.id,
    coalesce(new.email, ''),
    coalesce(new.raw_user_meta_data ->> 'full_name', split_part(coalesce(new.email, ''), '@', 1)),
    'viewer'
  )
  on conflict (user_id) do nothing;
  return new;
end;
$$;

drop trigger if exists on_auth_user_created_portal_profile on auth.users;
create trigger on_auth_user_created_portal_profile
  after insert on auth.users
  for each row execute function public.handle_new_portal_user();

-- 2. Bảng API Keys (CHỈ lưu mã băm SHA-256 `key_hash`, tuyệt đối không lưu khóa gốc)
create table if not exists public.api_keys (
  id uuid primary key default gen_random_uuid(),
  owner_user_id uuid not null references public.portal_profiles(user_id) on delete cascade,
  name text not null,
  key_prefix text not null,
  key_hash text not null unique,
  key_type text not null default 'sandbox' check (key_type in ('service', 'sandbox', 'readonly')),
  scopes jsonb not null default '["docs:analyze", "docs:read"]'::jsonb,
  rate_limit_per_min integer not null default 15 check (rate_limit_per_min >= 0),
  daily_job_quota integer not null default 10 check (daily_job_quota >= 0),
  is_active boolean not null default true,
  expires_at timestamptz,
  last_used_at timestamptz,
  revoked_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists idx_api_keys_owner on public.api_keys (owner_user_id);
create index if not exists idx_api_keys_hash on public.api_keys (key_hash);
create index if not exists idx_api_keys_active on public.api_keys (is_active) where revoked_at is null;

-- 3. Bảng Audit Logs (ghi vết mọi thao tác quản trị key & phân quyền)
create table if not exists public.portal_audit_logs (
  id bigserial primary key,
  actor_user_id uuid references public.portal_profiles(user_id) on delete set null,
  actor_email text not null default '',
  action text not null,
  target_type text not null,
  target_id text not null,
  details jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create index if not exists idx_portal_audit_logs_created on public.portal_audit_logs (created_at desc);

-- 4. Mở rộng bảng `doc_jobs` cho cách ly Multi-Tenant (nullable để tương thích ngược 100% job cũ)
alter table public.doc_jobs
  add column if not exists api_key_id uuid references public.api_keys(id) on delete set null;

alter table public.doc_jobs
  add column if not exists owner_user_id uuid references public.portal_profiles(user_id) on delete set null;

create index if not exists idx_doc_jobs_api_key_id on public.doc_jobs (api_key_id);
create index if not exists idx_doc_jobs_owner_user_id on public.doc_jobs (owner_user_id);
create index if not exists idx_doc_jobs_created_at on public.doc_jobs (created_at desc);

-- 5. Bật Row Level Security (RLS) — chỉ Backend Nhóm 2.1 dùng SUPABASE_SERVICE_ROLE_KEY mới được đọc/ghi
alter table public.portal_profiles enable row level security;
alter table public.api_keys enable row level security;
alter table public.portal_audit_logs enable row level security;
