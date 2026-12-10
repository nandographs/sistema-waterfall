-- ============================================================================
-- LIGA AS MENSAGENS AGENDADAS — rode por ÚLTIMO, no projeto NOVO
-- ============================================================================
-- Gerado por instalacao/gerar.mjs.
--
-- ANTES:
--   1. instalar.sql já rodado e a função wa-relogio publicada;
--   2. pg_cron e pg_net ligadas em Database → Extensions;
--   3. troque o id logo abaixo pelo que aparece no endereço do painel:
--      supabase.com/dashboard/project/<id>
-- ============================================================================

begin;

select set_config('instalacao.projeto', 'cole-o-id-aqui', true);   -- <<< TROQUE AQUI

do $$
begin
  if current_setting('instalacao.projeto') !~ '^[a-z0-9]{20}$' then
    raise exception 'ABORTADO: troque cole-o-id-aqui pelo id do projeto novo (20 letras e números). Nada foi mudado.';
  end if;
end $$;

do $$
begin
  if not exists (select 1 from pg_extension where extname = 'pg_cron') then
    raise exception 'ABORTADO: a extensão pg_cron está desligada. Ligue em Database → Extensions.';
  end if;
  if not exists (select 1 from pg_extension where extname = 'pg_net') then
    raise exception 'ABORTADO: a extensão pg_net está desligada. Ligue em Database → Extensions.';
  end if;
  if not exists (select 1 from pg_extension where extname = 'supabase_vault') then
    raise exception 'ABORTADO: a extensão supabase_vault está desligada. Ligue em Database → Extensions.';
  end if;
  if not exists (select 1 from pg_proc where proname = 'pegar_relogio') then
    raise exception 'ABORTADO: falta a trava do relógio. Rode sql/036_mensagens_agendadas.sql primeiro.';
  end if;
end $$;
do $$
begin
  if not exists (select 1 from vault.secrets where name = 'relogio_token') then
    perform vault.create_secret(
      replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', ''),
      'relogio_token',
      'Prova para a Edge Function wa-relogio que a chamada veio do pg_cron.'
    );
  end if;
end $$;
create or replace function public.conferir_token_relogio(token text)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select coalesce(
    (select decrypted_secret = token from vault.decrypted_secrets where name = 'relogio_token'),
    false
  )
$$;
revoke all on function public.conferir_token_relogio(text) from public, anon, authenticated;
grant execute on function public.conferir_token_relogio(text) to service_role;
do $$
begin
  if exists (select 1 from cron.job where jobname = 'wa-relogio') then
    perform cron.unschedule('wa-relogio');
  end if;
end $$;
select cron.schedule(
  'wa-relogio',
  '30 seconds',
  replace($cmd$
    select net.http_post(
      url := 'https://ID_DO_PROJETO.supabase.co/functions/v1/wa-relogio',
      headers := jsonb_build_object(
        'Content-Type', 'application/json',
        'x-relogio-token', (select decrypted_secret from vault.decrypted_secrets where name = 'relogio_token')
      ),
      body := '{}'::jsonb,
      timeout_milliseconds := 5000
    )
  $cmd$, 'ID_DO_PROJETO', current_setting('instalacao.projeto'))
);

commit;

notify pgrst, 'reload schema';

select jobname, schedule, active from cron.job where jobname = 'wa-relogio';
