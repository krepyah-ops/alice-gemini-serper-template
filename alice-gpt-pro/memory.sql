-- Run only in the intended Supabase project after approval.
create table if not exists public.alice_voice_memory (
  user_id text primary key,
  note text not null check (char_length(note) <= 500),
  updated_at timestamptz not null default now()
);
alter table public.alice_voice_memory enable row level security;
revoke all on table public.alice_voice_memory from anon, authenticated, public;
grant select, insert, update, delete on table public.alice_voice_memory to service_role;
