-- ============================================================================
-- Waterfall — Migração 037: o despertador do relógio (pg_cron)
-- ============================================================================
-- Rode este arquivo INTEIRO no SQL Editor do Supabase, depois da 036 E DEPOIS
-- de publicar a função `wa-relogio`:
--     cmd /c npx supabase functions deploy wa-relogio
-- É idempotente (pode rodar de novo) e NÃO APAGA NADA.
--
-- ANTES: ligue as extensões `pg_cron` e `pg_net` em Database → Extensions.
--
-- O que ela traz:
--   1. Um segredo no Vault do banco (`relogio_token`). É ele que prova para a
--      função `wa-relogio` que quem chamou foi o próprio banco, e não um
--      estranho na internet (a função não exige login, ver config.toml).
--   2. `conferir_token_relogio()`: a função confere o segredo perguntando ao
--      banco. Assim o segredo existe num lugar só, e ninguém precisa copiá-lo.
--   3. O agendamento: a cada 30 segundos, o pg_cron chama a `wa-relogio`.
--
-- PARA DESLIGAR O RELÓGIO (se precisar parar tudo de uma vez):
--     select cron.unschedule('wa-relogio');
-- Para religar, rode este arquivo de novo.
-- ============================================================================

-- Trava: sem as extensões e sem a 036, nada abaixo funciona.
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

-- ---------------------------------------------------------------------------
-- 1. O SEGREDO
-- ---------------------------------------------------------------------------
-- Criado só se ainda não existe: rodar de novo não troca o segredo.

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

-- ---------------------------------------------------------------------------
-- 2. A CONFERÊNCIA DO SEGREDO
-- ---------------------------------------------------------------------------
-- Só a service_role (as Edge Functions) pode chamar. Nem quem está logado no
-- sistema consegue perguntar "este é o segredo?".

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

-- ---------------------------------------------------------------------------
-- 3. O DESPERTADOR: a cada 30 segundos
-- ---------------------------------------------------------------------------
-- O comando roda DENTRO do banco: o pg_net manda um POST para a função, com o
-- segredo lido do Vault na hora (ele não fica escrito na tabela do cron).
-- A função responde na hora e trabalha em segundo plano — por isso 5 s de
-- tempo limite bastam.

do $$
begin
  if exists (select 1 from cron.job where jobname = 'wa-relogio') then
    perform cron.unschedule('wa-relogio');
  end if;
end $$;

select cron.schedule(
  'wa-relogio',
  '30 seconds',
  $cmd$
    select net.http_post(
      url := 'https://tvakqrqvnaefubvqewtz.supabase.co/functions/v1/wa-relogio',
      headers := jsonb_build_object(
        'Content-Type', 'application/json',
        'x-relogio-token', (select decrypted_secret from vault.decrypted_secrets where name = 'relogio_token')
      ),
      body := '{}'::jsonb,
      timeout_milliseconds := 5000
    )
  $cmd$
);

notify pgrst, 'reload schema';

-- ============================================================================
-- CONFERÊNCIA (rode depois, separado):
--
--   select jobname, schedule, active from cron.job where jobname = 'wa-relogio';
--   -- uma linha: wa-relogio | 30 seconds | true
--
--   -- Espere 1 minuto e veja se o banco está conseguindo chamar a função:
--   select status_code, left(content::text, 60) as resposta, created
--     from net._http_response order by created desc limit 5;
--   -- status 200 e resposta {"ok":true}. 401 = segredo não confere;
--   -- 404 = a função wa-relogio não foi publicada.
--
--   select ultima_volta from public.relogio;
--   -- de poucos segundos atrás
-- ============================================================================
