create table public.dashboard_info_post (
  id uuid primary key default gen_random_uuid(),
  title text not null check (length(btrim(title)) between 1 and 150),
  content text not null check (length(btrim(content)) between 1 and 10000),
  is_visible boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  created_by uuid references auth.users(id) on delete set null,
  updated_by uuid references auth.users(id) on delete set null
);

create index dashboard_info_post_visible_created_idx
  on public.dashboard_info_post (is_visible, created_at desc);

create table public.dashboard_info_post_attachment (
  id uuid primary key default gen_random_uuid(),
  post_id uuid not null references public.dashboard_info_post(id) on delete cascade,
  storage_path text not null unique,
  file_name text not null check (length(btrim(file_name)) between 1 and 255),
  content_type text not null check (content_type in (
    'application/pdf',
    'application/vnd.ms-excel',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'application/vnd.ms-excel.sheet.macroEnabled.12',
    'application/msword',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'application/vnd.ms-powerpoint',
    'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    'image/png',
    'image/jpeg'
  )),
  file_size bigint not null check (file_size between 1 and 10485760),
  created_at timestamptz not null default now()
);

create index dashboard_info_post_attachment_post_idx
  on public.dashboard_info_post_attachment (post_id, created_at);

alter table public.dashboard_info_post enable row level security;
alter table public.dashboard_info_post_attachment enable row level security;

revoke all on public.dashboard_info_post, public.dashboard_info_post_attachment from public, anon;
grant select, insert, update, delete on public.dashboard_info_post, public.dashboard_info_post_attachment to authenticated;

create policy "active users read visible dashboard info posts"
  on public.dashboard_info_post
  for select
  to authenticated
  using (
    public.current_account_is_active()
    and (is_visible or public.current_account_is_admin())
  );

create policy "admins manage dashboard info posts"
  on public.dashboard_info_post
  for all
  to authenticated
  using (public.current_account_is_admin())
  with check (public.current_account_is_admin());

create policy "active users read visible dashboard info attachments"
  on public.dashboard_info_post_attachment
  for select
  to authenticated
  using (
    public.current_account_is_active()
    and exists (
      select 1
        from public.dashboard_info_post as post
       where post.id = dashboard_info_post_attachment.post_id
         and (post.is_visible or public.current_account_is_admin())
    )
  );

create policy "admins manage dashboard info attachments"
  on public.dashboard_info_post_attachment
  for all
  to authenticated
  using (public.current_account_is_admin())
  with check (
    public.current_account_is_admin()
    and exists (
      select 1
        from public.dashboard_info_post as post
       where post.id = dashboard_info_post_attachment.post_id
    )
  );

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'dashboard-info-files',
  'dashboard-info-files',
  false,
  10485760,
  array[
    'application/pdf',
    'application/vnd.ms-excel',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'application/vnd.ms-excel.sheet.macroEnabled.12',
    'application/msword',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'application/vnd.ms-powerpoint',
    'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    'image/png',
    'image/jpeg'
  ]
)
on conflict (id) do update
  set name = excluded.name,
      public = excluded.public,
      file_size_limit = excluded.file_size_limit,
      allowed_mime_types = excluded.allowed_mime_types;

create policy "active users read visible dashboard info files"
  on storage.objects
  for select
  to authenticated
  using (
    bucket_id = 'dashboard-info-files'
    and public.current_account_is_active()
    and (
      public.current_account_is_admin()
      or exists (
        select 1
          from public.dashboard_info_post_attachment as attachment
          join public.dashboard_info_post as post on post.id = attachment.post_id
         where attachment.storage_path = storage.objects.name
           and post.is_visible
      )
    )
  );

create policy "admins upload dashboard info files"
  on storage.objects
  for insert
  to authenticated
  with check (
    bucket_id = 'dashboard-info-files'
    and public.current_account_is_admin()
    and exists (
      select 1
        from public.dashboard_info_post as post
       where post.id::text = (storage.foldername(name))[1]
    )
  );

create policy "admins delete dashboard info files"
  on storage.objects
  for delete
  to authenticated
  using (bucket_id = 'dashboard-info-files' and public.current_account_is_admin());

comment on table public.dashboard_info_post is
  'ダッシュボードのInfo欄に掲載する管理者向け投稿。一般利用者には表示中の投稿だけを公開する。';

comment on table public.dashboard_info_post_attachment is
  'Info投稿の非公開Storage添付ファイルと表示用メタデータ。';
