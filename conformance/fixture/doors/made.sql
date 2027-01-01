-- A small project as people build them: teams, their notes, comments, and a table that nobody may see
create table public.conf_door_codes (id int primary key, code text unique not null);
create table public.conf_door_teams (id int primary key, name text unique not null, owner uuid);
create table public.conf_door_members (team_id int references public.conf_door_teams (id), user_id uuid, role text not null default 'reader', primary key (team_id, user_id));
create table public.conf_door_notes (
  id int primary key, team_id int constraint conf_door_notes_team_fkey references public.conf_door_teams (id), owner uuid not null, title text unique not null,
  state text not null default 'draft', place int constraint conf_door_notes_place_check check (place < 100), secret text, code_id int constraint conf_door_notes_code_fkey references public.conf_door_codes (id));
create table public.conf_door_comments (id int primary key, note_id int not null constraint conf_door_comments_note_fkey references public.conf_door_notes (id) on delete cascade, author uuid not null, body text);
create table public.conf_door_stars (note_id int references public.conf_door_notes (id) on delete cascade, user_id uuid, primary key (note_id, user_id));

-- Looks past the rules of the table that it reads, as such functions are written
create function public.conf_door_role(team int) returns text language sql stable security definer set search_path = ''
  as 'select m.role from public.conf_door_members as m where m.team_id = team and m.user_id = auth.uid()';
create function public.conf_door_found(word text) returns setof public.conf_door_notes language sql stable
  as 'select * from public.conf_door_notes where title like word';
create function public.conf_door_count() returns bigint language sql stable as 'select count(*) from public.conf_door_notes';
create function public.conf_door_secret(nr int) returns text language plpgsql stable as $$
declare found text;
begin
  select n.secret into found from public.conf_door_notes as n where n.id = nr;
  return found;
end $$;
create function public.conf_door_recode(nr int, code int) returns int language plpgsql as $$
begin
  update public.conf_door_notes set code_id = code where id = nr;
  return nr;
end $$;
create function public.conf_door_retitle(nr int, title text, place int) returns table (id int, state text) language plpgsql as $$
declare many int; word text := 'shared';
begin
  if exists (select 1 from public.conf_door_notes as n where n.id = nr and case when n.state = word then true else n.place > 0 end) then
    update public.conf_door_notes as n set title = conf_door_retitle.title, place = conf_door_retitle.place where n.id = nr;
    get diagnostics many = row_count;
  end if;
  return query select n.id, n.state from public.conf_door_notes as n where n.id = nr and many > 0;
end $$;
create view public.conf_door_all with (security_invoker = true) as select id, title, secret from public.conf_door_notes;
create view public.conf_door_list with (security_invoker = true) as select id, title, team_id from public.conf_door_notes;

alter table public.conf_door_codes enable row level security; alter table public.conf_door_teams enable row level security;
alter table public.conf_door_members enable row level security; alter table public.conf_door_notes enable row level security;
alter table public.conf_door_comments enable row level security; alter table public.conf_door_stars enable row level security;

create policy "teams of mine" on public.conf_door_teams for select to authenticated using (public.conf_door_role(id) is not null or owner = auth.uid());
create policy "myself" on public.conf_door_members for select to authenticated using (user_id = auth.uid());
create policy "open to all" on public.conf_door_notes for select using (state = 'public');
create policy "mine" on public.conf_door_notes for select to authenticated using (owner = (select auth.uid()));
create policy "shared with my team" on public.conf_door_notes for select to authenticated
  using (state = 'shared' and exists (select 1 from public.conf_door_members as m where m.team_id = conf_door_notes.team_id and m.user_id = auth.uid()));
create policy "write mine" on public.conf_door_notes for insert to authenticated with check (owner = auth.uid() and state <> 'locked');
create policy "change mine" on public.conf_door_notes for update to authenticated using (owner = auth.uid()) with check (owner = auth.uid() and state <> 'locked');
create policy "editors" on public.conf_door_notes for update to authenticated using (state = 'shared' and public.conf_door_role(team_id) = 'editor') with check (state in ('shared', 'public'));
create policy "drop drafts" on public.conf_door_notes for delete to authenticated using (owner = auth.uid() and state = 'draft');
create policy "where I see the note" on public.conf_door_comments for select using (exists (select 1 from public.conf_door_notes as n where n.id = conf_door_comments.note_id));
create policy "say something" on public.conf_door_comments for insert to authenticated with check (author = auth.uid() and exists (select 1 from public.conf_door_notes as n where n.id = note_id));
create policy "my stars" on public.conf_door_stars for all to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid());

-- A visitor may not ask for every column, and nobody but the owner's server for the codes
revoke all on public.conf_door_notes, public.conf_door_codes, public.conf_door_teams, public.conf_door_members, public.conf_door_comments, public.conf_door_stars, public.conf_door_list, public.conf_door_all from anon, authenticated;
grant select (id, title, state, team_id) on public.conf_door_notes to anon;
grant select (id, team_id, owner, title, state, place, code_id), insert, delete on public.conf_door_notes to authenticated;
grant update (team_id, owner, title, state, place, secret) on public.conf_door_notes to authenticated;
grant select on public.conf_door_codes, public.conf_door_teams, public.conf_door_list, public.conf_door_all to anon, authenticated;
grant select on public.conf_door_members to authenticated;
grant select on public.conf_door_comments to anon; grant select, insert on public.conf_door_comments to authenticated;
grant select, insert, update, delete on public.conf_door_stars to authenticated;
alter publication supabase_realtime add table public.conf_door_notes;
