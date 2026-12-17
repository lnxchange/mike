-- Migration date: 2026-12-17
-- Legacy and imported workflows have no proven author. Current sharing is
-- not proof either: removing the last editor must not restore trust.
alter table public.workflows
  add column if not exists creator_authored boolean not null default false;
