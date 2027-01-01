-- Run this in the WEBSITE project's Supabase SQL Editor.
-- The bot writes through its website service-role client. The website resolves
-- a redirect through the public RPC, which returns only the target URL.

-- Legacy schema for /r/... links already sent in older Discord messages.
-- New announcements link to website detail pages and do not write this table.
create table if not exists public.bot_link_redirects (
    id uuid primary key,
    category text not null check (category in ('events', 'jobs', 'scholarships')),
    bot_dedup_key text not null,
    target_url text not null
        check (target_url ~* '^https?://[^[:space:]]+$')
        check (char_length(target_url) <= 2048),
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now(),
    unique (category, bot_dedup_key)
);

alter table public.bot_link_redirects enable row level security;

revoke all on table public.bot_link_redirects from anon, authenticated, service_role;
grant select, insert, update on table public.bot_link_redirects to service_role;

create or replace function public.resolve_bot_link_redirect(
    p_category text,
    p_id uuid
)
returns table (target_url text)
language sql
stable
security definer
set search_path = ''
as $$
    select redirect.target_url
    from public.bot_link_redirects as redirect
    where redirect.category = p_category
      and redirect.id = p_id;
$$;

revoke all on function public.resolve_bot_link_redirect(text, uuid) from public;
grant execute on function public.resolve_bot_link_redirect(text, uuid) to anon, authenticated, service_role;
