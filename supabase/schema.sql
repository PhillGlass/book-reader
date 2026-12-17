-- =====================================================================
-- Book Reader — schema Supabase
-- Da eseguire UNA volta in: Supabase > SQL Editor > New query > Run
-- =====================================================================

-- Libri (uno per riga). Progressi, capitoli letti, segnalibri ed
-- evidenziazioni stanno nella stessa riga: l'app è per un solo utente,
-- quindi "vince l'ultima modifica" (updated_at) è sufficiente.
create table if not exists public.books (
  id              uuid primary key,
  user_id         uuid not null default auth.uid() references auth.users(id) on delete cascade,
  title           text not null default '',
  author          text not null default '',
  cover           text,                    -- miniatura (data URL, piccola)
  epub_path       text,                    -- percorso nello storage
  companion_path  text,                    -- percorso del pacchetto (zip/json)
  companion_name  text,
  cfi             text,                    -- posizione di lettura
  percent         real not null default 0,
  read_up_to      integer not null default 0,  -- letto fino al capitolo N
  bookmarks       jsonb not null default '[]'::jsonb,
  highlights      jsonb not null default '[]'::jsonb,
  added_at        timestamptz not null default now(),
  last_opened_at  timestamptz,
  updated_at      timestamptz not null default now()
);

-- aggiunta successiva: capitoli scelti a mano (eseguire di nuovo lo script è sicuro)
alter table public.books add column if not exists chapter_sel jsonb;
-- aggiunta successiva: audio caricati per riassunti e schede
alter table public.books add column if not exists audio jsonb not null default '{}'::jsonb;
-- inizio dell'ultimo gruppo di capitoli segnati come letti (filtro «nuove» delle schede)
alter table public.books add column if not exists prev_read_up_to integer;

create index if not exists books_user_idx on public.books(user_id);

-- Impostazioni di lettura (tema, carattere, ...)
create table if not exists public.settings (
  user_id     uuid primary key default auth.uid() references auth.users(id) on delete cascade,
  prefs       jsonb not null default '{}'::jsonb,
  updated_at  timestamptz not null default now()
);

-- Accesso alle tabelle tramite l'API (serve se "Grant API access to new tables
-- automatically" è disattivato): solo per gli utenti che hanno fatto l'accesso.
grant usage on schema public to authenticated;
grant select, insert, update, delete on public.books, public.settings to authenticated;
revoke all on public.books, public.settings from anon;

-- Sicurezza: ognuno vede e modifica solo le proprie righe
alter table public.books    enable row level security;
alter table public.settings enable row level security;

drop policy if exists "books_own" on public.books;
create policy "books_own" on public.books
  for all to authenticated
  using (user_id = auth.uid())
  with check (user_id = auth.uid());

drop policy if exists "settings_own" on public.settings;
create policy "settings_own" on public.settings
  for all to authenticated
  using (user_id = auth.uid())
  with check (user_id = auth.uid());

-- Storage privato per EPUB e pacchetti: percorso <user_id>/<book_id>/<file>
insert into storage.buckets (id, name, public)
values ('books', 'books', false)
on conflict (id) do nothing;

drop policy if exists "books_files_select" on storage.objects;
create policy "books_files_select" on storage.objects
  for select to authenticated
  using (bucket_id = 'books' and (storage.foldername(name))[1] = auth.uid()::text);

drop policy if exists "books_files_insert" on storage.objects;
create policy "books_files_insert" on storage.objects
  for insert to authenticated
  with check (bucket_id = 'books' and (storage.foldername(name))[1] = auth.uid()::text);

drop policy if exists "books_files_update" on storage.objects;
create policy "books_files_update" on storage.objects
  for update to authenticated
  using (bucket_id = 'books' and (storage.foldername(name))[1] = auth.uid()::text);

drop policy if exists "books_files_delete" on storage.objects;
create policy "books_files_delete" on storage.objects
  for delete to authenticated
  using (bucket_id = 'books' and (storage.foldername(name))[1] = auth.uid()::text);
