-- =====================================================================
-- RozkladX: «Мій профіль» — користувач редагує власний профіль
-- Виконати один раз після schema.sql і teachers.sql: Supabase → SQL Editor → вставити → Run.
-- Повторний запуск безпечний.
--
-- Що може змінити сам користувач:
--   ПІБ — завжди;
--   групу — лише поки заявка старости на розгляді (pending); після підтвердження групу змінює адмін;
--   пошту й пароль — через Supabase Auth на сайті (лист підтвердження на нову пошту).
-- Роль змінити не може — лише адмін (admin_set_role).
-- =====================================================================

create or replace function public.update_my_profile(p_full_name text, p_group text default null) returns json
language plpgsql security definer set search_path = public as $$
declare r public.profiles;
begin
  if auth.uid() is null then raise exception 'Спершу увійдіть'; end if;
  perform public.ensure_profile();
  if nullif(trim(coalesce(p_full_name, '')), '') is null then raise exception 'Вкажіть ПІБ'; end if;
  if length(trim(p_full_name)) > 120 then raise exception 'ПІБ задовге'; end if;
  select * into r from public.profiles where id = auth.uid();
  if nullif(p_group, '') is not null and p_group is distinct from r.group_name then
    if r.role <> 'pending' or r.requested_role is not null then
      raise exception 'Групу після підтвердження змінює адміністратор';
    end if;
  end if;
  update public.profiles
     set full_name = trim(p_full_name),
         group_name = case when r.role = 'pending' and r.requested_role is null and nullif(p_group, '') is not null
                           then p_group else group_name end
   where id = auth.uid()
  returning * into r;
  return row_to_json(r);
end $$;

-- пошта в профілі завжди така сама, як в акаунті (після підтвердження нової пошти)
create or replace function public.sync_profile_email() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if new.email is distinct from old.email then
    update public.profiles set email = new.email where id = new.id;
  end if;
  return new;
end $$;
drop trigger if exists on_auth_user_email_changed on auth.users;
create trigger on_auth_user_email_changed after update of email on auth.users
  for each row execute function public.sync_profile_email();

grant execute on function public.update_my_profile(text, text) to authenticated;
revoke execute on function public.update_my_profile(text, text) from anon, public;

-- одразу оновити список функцій для сайту
notify pgrst, 'reload schema';
