alter table public.dashboard_external_app_link
  add column title text,
  add column description text not null default '',
  add column is_visible boolean not null default true,
  add column display_order integer not null default 100;

update public.dashboard_external_app_link
   set title = case app_key
     when 'desknet' then 'desknet''s NEO'
     when 'jinjer' then 'ジンジャー'
     when 'line' then 'LINE'
     when 'bill_one' then 'Bill One'
   end,
       description = case app_key
     when 'desknet' then '社内ポータル・ワークフロー'
     when 'jinjer' then '人事・勤怠'
     when 'line' then '社内連絡'
     when 'bill_one' then '請求書管理'
   end,
       display_order = case app_key
     when 'desknet' then 10
     when 'jinjer' then 20
     when 'line' then 30
     when 'bill_one' then 40
     else 100
   end;

alter table public.dashboard_external_app_link
  alter column title set not null,
  drop constraint ck_dashboard_external_app_link_key,
  add constraint ck_dashboard_external_app_link_key
    check (app_key ~ '^[a-z0-9][a-z0-9_-]{0,63}$'),
  add constraint ck_dashboard_external_app_link_title
    check (length(title) between 1 and 100 and title = btrim(title)),
  add constraint ck_dashboard_external_app_link_description
    check (length(description) <= 300);
