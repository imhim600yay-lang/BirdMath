-- ============================================================
-- BIRD MATH — Supabase PostgreSQL Schema & RLS Policies
-- ============================================================

-- 1. User Profiles
create table if not exists public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  username text not null unique check (char_length(username) between 3 and 24),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table public.profiles enable row level security;

create policy "Users can view their own profile"
  on public.profiles for select
  using (auth.uid() = id);

create policy "Users can insert their own profile"
  on public.profiles for insert
  with check (auth.uid() = id);

create policy "Users can update their own profile"
  on public.profiles for update
  using (auth.uid() = id)
  with check (auth.uid() = id);

create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  desired_username text;
begin
  desired_username := coalesce(
    nullif(trim(new.raw_user_meta_data ->> 'username'), ''),
    split_part(new.email, '@', 1)
  );
  desired_username := left(regexp_replace(desired_username, '[^a-zA-Z0-9_.-]', '_', 'g'), 24);
  if char_length(desired_username) < 3 then
    desired_username := 'player_' || left(replace(new.id::text, '-', ''), 6);
  end if;

  insert into public.profiles (id, username)
  values (new.id, desired_username)
  on conflict (id) do nothing;

  return new;
end;
$$;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function public.handle_new_user();

-- 2. Cloud Game Saves
create table if not exists public.game_saves (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  game_id text not null check (char_length(game_id) between 1 and 64),
  progress_data jsonb not null default '{}'::jsonb,
  current_level integer not null default 1 check (current_level >= 1 and current_level <= 9999),
  high_score bigint not null default 0 check (high_score >= 0),
  achievements jsonb not null default '[]'::jsonb,
  settings jsonb not null default '{}'::jsonb,
  last_played_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (user_id, game_id)
);

create index if not exists idx_game_saves_user on public.game_saves (user_id);

alter table public.game_saves enable row level security;

create policy "Users can view their own saves"
  on public.game_saves for select
  using (auth.uid() = user_id);

create policy "Users can create their own saves"
  on public.game_saves for insert
  with check (auth.uid() = user_id);

create policy "Users can update their own saves"
  on public.game_saves for update
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);

create policy "Users can delete their own saves"
  on public.game_saves for delete
  using (auth.uid() = user_id);

-- 3. Favorite Games
create table if not exists public.favorite_games (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  game_id text not null check (char_length(game_id) between 1 and 64),
  created_at timestamptz not null default now(),
  unique (user_id, game_id)
);

create index if not exists idx_favorite_games_user on public.favorite_games (user_id);

alter table public.favorite_games enable row level security;

create policy "Users can read their own favorites"
  on public.favorite_games for select
  using (auth.uid() = user_id);

create policy "Users can add their own favorites"
  on public.favorite_games for insert
  with check (auth.uid() = user_id);

create policy "Users can remove their own favorites"
  on public.favorite_games for delete
  using (auth.uid() = user_id);

-- 4. Recently Played Games
create table if not exists public.recently_played (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  game_id text not null check (char_length(game_id) between 1 and 64),
  played_at timestamptz not null default now(),
  unique (user_id, game_id)
);

create index if not exists idx_recently_played_user on public.recently_played (user_id, played_at desc);

alter table public.recently_played enable row level security;

create policy "Users can view their own recently played"
  on public.recently_played for select
  using (auth.uid() = user_id);

create policy "Users can insert their own recently played"
  on public.recently_played for insert
  with check (auth.uid() = user_id);

create policy "Users can update their own recently played"
  on public.recently_played for update
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);

-- 5. Game Statistics
create table if not exists public.game_stats (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  game_id text not null check (char_length(game_id) between 1 and 64),
  play_count integer not null default 1 check (play_count >= 0),
  best_score bigint not null default 0 check (best_score >= 0),
  last_played_at timestamptz not null default now(),
  unique (user_id, game_id)
);

create index if not exists idx_game_stats_user on public.game_stats (user_id);

alter table public.game_stats enable row level security;

create policy "Users can view their own game stats"
  on public.game_stats for select
  using (auth.uid() = user_id);

create policy "Users can insert their own game stats"
  on public.game_stats for insert
  with check (auth.uid() = user_id);

create policy "Users can update their own game stats"
  on public.game_stats for update
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);