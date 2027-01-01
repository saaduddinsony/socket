delete from public.conf_door_stars; delete from public.conf_door_comments; delete from public.conf_door_notes; delete from public.conf_door_members; delete from public.conf_door_teams; delete from public.conf_door_codes;
insert into public.conf_door_codes values (1, 'code-one'), (2, 'code-two');
insert into public.conf_door_teams values (1, 'Red', '00000000-0000-4000-8000-0000000000a1'), (2, 'Blue', '00000000-0000-4000-8000-0000000000b1'), (3, 'Hidden', null);
insert into public.conf_door_members values (1, '00000000-0000-4000-8000-0000000000a1', 'editor'), (1, '00000000-0000-4000-8000-0000000000b1', 'reader'), (2, '00000000-0000-4000-8000-0000000000b1', 'editor');
insert into public.conf_door_notes values
  (1, 1, '00000000-0000-4000-8000-0000000000a1', 'Ann draft', 'draft', 10, 'ann-secret-1', 1), (2, 1, '00000000-0000-4000-8000-0000000000a1', 'Ann shared', 'shared', 20, 'ann-secret-2', null),
  (3, 2, '00000000-0000-4000-8000-0000000000b1', 'Bob draft', 'draft', 30, 'bob-secret-3', 2), (4, 1, '00000000-0000-4000-8000-0000000000b1', 'Bob shared', 'shared', 40, 'bob-secret-4', null),
  (5, 2, '00000000-0000-4000-8000-0000000000b1', 'Bob blue', 'shared', 50, 'bob-secret-5', 2), (6, null, '00000000-0000-4000-8000-0000000000b1', 'Bob public', 'public', 60, 'bob-secret-6', 1),
  (7, 3, '00000000-0000-4000-8000-0000000000c1', 'Zoe draft', 'draft', 70, 'zoe-secret-7', 2);
insert into public.conf_door_comments values (1, 1, '00000000-0000-4000-8000-0000000000a1', 'on Ann draft'), (2, 2, '00000000-0000-4000-8000-0000000000b1', 'on Ann shared'),
  (3, 3, '00000000-0000-4000-8000-0000000000b1', 'on Bob draft'), (4, 6, '00000000-0000-4000-8000-0000000000a1', 'on Bob public'), (5, 7, '00000000-0000-4000-8000-0000000000c1', 'on Zoe draft');
insert into public.conf_door_stars values (2, '00000000-0000-4000-8000-0000000000a1'), (6, '00000000-0000-4000-8000-0000000000a1'), (6, '00000000-0000-4000-8000-0000000000b1');
