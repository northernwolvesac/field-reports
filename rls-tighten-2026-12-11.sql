-- 12/11/2026 tighten RLS (Ruslan approved) before the Claude connector goes live. RUN in the Supabase SQL editor 12/11/2026.
-- projects: delete = admin only; update = office roles; insert = office or estimator
-- project_files: anyone signed in may add; change / delete = uploader, office, or an estimator on estimate files
-- reports: no more "update anyone"; the author (change orders only while draft) or office roles
begin;
create or replace function public.is_office() returns boolean language sql stable security definer set search_path = public as $f$
  select public.user_has_role(array['admin','manager','lead_pm','project_manager','apm','pm_limited']);
$f$;

drop policy if exists projects_delete on public.projects;
create policy projects_delete on public.projects for delete to authenticated using (public.user_has_role(array['admin']));
drop policy if exists projects_update on public.projects;
create policy projects_update on public.projects for update to authenticated using (public.is_office()) with check (public.is_office());
drop policy if exists projects_insert on public.projects;
create policy projects_insert on public.projects for insert to authenticated with check (public.is_office() or public.is_estimator());

drop policy if exists project_files_write on public.project_files;
create policy project_files_insert on public.project_files for insert to authenticated with check (true);
create policy project_files_update on public.project_files for update to authenticated
  using (uploaded_by = auth.uid() or public.is_office() or (estimate_id is not null and public.is_estimator()));
create policy project_files_delete on public.project_files for delete to authenticated
  using (uploaded_by = auth.uid() or public.is_office() or (estimate_id is not null and public.is_estimator()));

drop policy if exists reports_update on public.reports;
create policy reports_update_own on public.reports for update to authenticated
  using (tech_id = auth.uid() and (status = 'draft' or report_type is distinct from 'change-order'));
create policy reports_update_office on public.reports for update to authenticated using (public.is_office());
commit;
