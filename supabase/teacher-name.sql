-- =====================================================================
-- RozkladX: викладач прив'язує акаунт до себе в розкладі («Круш О.Є.»), а не до групи
-- Виконати один раз після schema.sql, teachers.sql і profile.sql: Supabase → SQL Editor → Run.
-- Повторний запуск безпечний.
--
-- teacher_name — лише «хто я в розкладі»: сайт після входу відкриває розклад цього викладача.
-- Прав це не дає: роль «викладач» і далі підтверджує лише головний адмін.
-- =====================================================================

alter table public.profiles add column if not exists teacher_name text;

-- власна прив'язка до викладача (або зняти: порожньо)
create or replace function public.set_my_teacher_name(p_name text) returns json
language plpgsql security definer set search_path = public as $$
declare r public.profiles;
begin
  if auth.uid() is null then raise exception 'Спершу увійдіть'; end if;
  perform public.ensure_profile();
  if length(coalesce(p_name, '')) > 80 then raise exception 'Задовге ім''я'; end if;
  update public.profiles set teacher_name = nullif(trim(coalesce(p_name, '')), '')
   where id = auth.uid()
  returning * into r;
  return row_to_json(r);
end $$;

-- реєстрація «я — викладач» без посилання-запрошення: лише ЗАЯВКА на роль викладача
-- (як після посилання #teach=…); підтверджує її тільки головний адмін
create or replace function public.request_teacher(p_name text) returns json
language plpgsql security definer set search_path = public as $$
declare r public.profiles;
begin
  if auth.uid() is null then raise exception 'Спершу увійдіть'; end if;
  perform public.ensure_profile();
  update public.profiles
     set teacher_name = nullif(trim(coalesce(p_name, '')), ''),
         requested_role = case when role = 'pending' then 'teacher' else requested_role end,
         group_name = case when role = 'pending' then null else group_name end
   where id = auth.uid()
  returning * into r;
  return row_to_json(r);
end $$;

grant execute on function public.set_my_teacher_name(text), public.request_teacher(text) to authenticated;
revoke execute on function public.set_my_teacher_name(text), public.request_teacher(text) from anon, public;

notify pgrst, 'reload schema';
