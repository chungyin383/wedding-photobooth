-- Run only against a disposable, freshly reset test database: sequences are not transactional.
begin;

create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions, pg_catalog;
select setval('public.photobooth_upload_code_seq', 1, false);
select plan(18);
set local role service_role;

select is(
  public.photobooth_create_upload('test-original-001.jpg')->>'code',
  '001',
  'upload codes start at 001'
);
select is(
  public.photobooth_create_upload('test-original-002.jpg')->>'code',
  '002',
  'upload codes increment atomically'
);

select is(
  (public.photobooth_claim_generation('001', 1::smallint, true, '00000000-0000-4000-8000-000000000001', 'test-effect-a.jpg')->>'claimed')::boolean,
  true,
  'the first generation request claims the effect'
);
select is(
  (public.photobooth_claim_generation('001', 1::smallint, true, '00000000-0000-4000-8000-000000000002', 'duplicate-effect-a.jpg')->>'claimed')::boolean,
  false,
  'a duplicate request joins the claimed generation'
);
select is(
  public.photobooth_claim_generation('001', 1::smallint, true, '00000000-0000-4000-8000-000000000003', 'another-effect-a.jpg')->'generation'->>'id',
  '00000000-0000-4000-8000-000000000001',
  'duplicate requests receive the original generation id'
);
select is(
  public.photobooth_complete_generation('00000000-0000-4000-8000-000000000001')->>'status',
  'ready',
  'completion persists the generated result as ready'
);
select ok(
  (select ready_at between now() + interval '29 seconds' and now() + interval '31 seconds'
   from public.photobooth_generations where id = '00000000-0000-4000-8000-000000000001'),
  'mock results become available after approximately 30 seconds'
);

update public.photobooth_generations
set ready_at = now() - interval '1 second'
where id = '00000000-0000-4000-8000-000000000001';

select is(
  (public.photobooth_confirm_print('001', 1::smallint, '00000000-0000-4000-8000-000000000001', 'test-snapshot-a.jpg')->>'inserted')::boolean,
  true,
  'a ready generation can be confirmed into the print queue'
);
select is(
  (public.photobooth_confirm_print('001', 1::smallint, '00000000-0000-4000-8000-000000000001', 'duplicate-snapshot-a.jpg')->>'inserted')::boolean,
  false,
  'confirming the same print twice does not replace its snapshot'
);
select throws_ok(
  $$update public.photobooth_prints set snapshot_path = 'replaced-snapshot.jpg' where code = 'A001'$$,
  'P0001',
  'print snapshots are immutable',
  'the snapshot storage path cannot be changed'
);

select is(
  (public.photobooth_delete_upload('001')->>'found')::boolean,
  true,
  'staff can soft-delete an original'
);
select is(
  (select count(*) from public.photobooth_prints where code = 'A001'),
  1::bigint,
  'deleting an original preserves the print snapshot'
);
select is(
  (public.photobooth_delete_generation('001', 1::smallint)->>'found')::boolean,
  true,
  'staff can delete a generated effect'
);
select is(
  (select count(*) from public.photobooth_prints where code = 'A001'),
  1::bigint,
  'deleting an effect preserves the print snapshot'
);
select is(
  public.photobooth_create_upload('test-original-003.jpg')->>'code',
  '003',
  'deleting an upload never reuses its issued code'
);

reset role;
select setval('public.photobooth_upload_code_seq', 998, true);
set local role service_role;
select is(
  public.photobooth_create_upload('test-original-999.jpg')->>'code',
  '999',
  'the last available upload code is issued'
);
select is(
  public.photobooth_create_upload('test-overflow.jpg'),
  null::jsonb,
  'exhaustion returns null rather than a sequence exception'
);
select is(
  public.photobooth_create_upload('test-overflow-again.jpg'),
  null::jsonb,
  'subsequent exhausted requests also return null'
);

select * from finish();
rollback;
