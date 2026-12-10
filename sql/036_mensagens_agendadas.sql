-- ============================================================================
-- Waterfall — Migração 036: mensagens agendadas
-- ============================================================================
-- Rode este arquivo INTEIRO no SQL Editor do Supabase, depois da 035.
-- É idempotente (pode rodar de novo) e NÃO APAGA NADA.
--
-- O que ela traz:
--   1. `mensagens_agendadas`: o texto, a conversa e a hora em que deve sair.
--   2. `mensagens.automacao`: marca a mensagem que saiu sozinha ('agendada' ou
--      'campanha'). É o que faz a tela desenhar o reloginho no balão.
--   3. `relogio`: a trava do relógio que roda a cada 30 s (ver abaixo).
--
-- A REGRA QUE MANDA EM TUDO: o banco é quem sabe o que falta enviar. Nenhuma
-- fila fica na memória de servidor nenhum. Se a função cair no meio, a linha
-- continua aqui, e a próxima volta do relógio sabe exatamente onde parou.
--
-- QUEM ESCREVE: só as Edge Functions (service_role). O navegador LÊ as
-- agendadas das conversas que pode ver, e pede para agendar ou cancelar pela
-- função, que confere tudo no servidor (texto, horário, dono do número).
-- ============================================================================

begin;

-- Trava: sem a 034, a função que diz quem vê qual conversa não existe.
do $$
begin
  if not exists (select 1 from pg_proc where proname = 'pode_ver_conversa') then
    raise exception 'ABORTADO: falta a função pode_ver_conversa(). Rode sql/034_whatsapp_por_usuario.sql primeiro.';
  end if;
end $$;

-- ---------------------------------------------------------------------------
-- 1. MENSAGENS AGENDADAS
-- ---------------------------------------------------------------------------

create table if not exists public.mensagens_agendadas (
  id            uuid primary key default gen_random_uuid(),

  -- `cascade`: apagar a conversa apaga o que estava agendado para ela. Mensagem
  -- agendada sem conversa não tem para quem ir.
  conversa_id   uuid not null references public.conversas(id) on delete cascade,

  -- 4096 é o limite que o próprio WhatsApp aceita numa mensagem de texto.
  texto         text not null check (length(btrim(texto)) > 0 and length(texto) <= 4096),

  -- Guardado em UTC (timestamptz). A tela escolhe no horário de Brasília e a
  -- função converte antes de gravar.
  enviar_em     timestamptz not null,

  -- pendente  → esperando a hora
  -- enviando  → o relógio pegou e está mandando agora
  -- enviada   → saiu (mensagem_id aponta para ela)
  -- cancelada → alguém cancelou antes da hora
  -- erro      → não saiu; o motivo fica em `erro`
  status        text not null default 'pendente'
                check (status in ('pendente', 'enviando', 'enviada', 'cancelada', 'erro')),
  erro          text,

  criado_por    uuid references auth.users(id) on delete set null,

  -- A mensagem que de fato saiu. `set null`: apagar a mensagem do histórico
  -- não apaga o registro de que ela foi agendada.
  mensagem_id   uuid references public.mensagens(id) on delete set null,

  criado_em     timestamptz not null default now(),
  -- Também diz há quanto tempo uma linha está em 'enviando'. Se a função cair
  -- no meio do envio, a linha fica presa nesse estado; o relógio usa este
  -- carimbo para perceber e marcar como erro em vez de deixá-la ali para sempre.
  atualizado_em timestamptz not null default now()
);

-- A consulta do relógio: "pendentes cuja hora já chegou, das mais antigas".
create index if not exists mensagens_agendadas_fila_idx
  on public.mensagens_agendadas (status, enviar_em);
-- A consulta da tela: "as agendadas desta conversa".
create index if not exists mensagens_agendadas_conversa_idx
  on public.mensagens_agendadas (conversa_id);

drop trigger if exists mensagens_agendadas_atualizado_em on public.mensagens_agendadas;
create trigger mensagens_agendadas_atualizado_em
  before update on public.mensagens_agendadas
  for each row execute function public.tocar_atualizado_em();

-- RLS: lê quem pode ver a conversa (a mesma regra das mensagens, migração 034).
-- Nenhuma política de escrita: agendar e cancelar passam pela Edge Function.
alter table public.mensagens_agendadas enable row level security;

drop policy if exists por_conversa_ler on public.mensagens_agendadas;
create policy por_conversa_ler on public.mensagens_agendadas
  for select to authenticated
  using (public.pode_ver_conversa(conversa_id));

revoke insert, update, delete on public.mensagens_agendadas from anon, authenticated;

-- ---------------------------------------------------------------------------
-- 2. A MARCA DE MENSAGEM AUTOMÁTICA
-- ---------------------------------------------------------------------------
-- Vazio = mandada por uma pessoa (pela tela ou pelo celular).

alter table public.mensagens
  add column if not exists automacao text;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'mensagens_automacao_check') then
    alter table public.mensagens
      add constraint mensagens_automacao_check
      check (automacao is null or automacao in ('agendada', 'campanha'));
  end if;
end $$;

-- ---------------------------------------------------------------------------
-- 3. A TRAVA DO RELÓGIO
-- ---------------------------------------------------------------------------
-- O relógio é uma Edge Function chamada a cada 30 s pelo pg_cron. Cada chamada
-- é independente: se uma volta demorar mais de 30 s, a próxima começaria por
-- cima dela. Esta linha única diz "tem uma volta rodando até tal hora".
--
-- POR QUE UM PRAZO E NÃO UM "rodando = true": se a função morrer no meio, um
-- booleano ficaria true para sempre e o relógio pararia de vez. Com prazo, a
-- trava vence sozinha e a volta seguinte assume.
--
-- (Mesmo sem a trava, nada sairia em dobro: cada mensagem é "pega" com
-- UPDATE ... WHERE status = 'pendente'. A trava existe para o motor das
-- campanhas, que precisa de "no máximo 1 envio por volta no sistema todo".)

create table if not exists public.relogio (
  id           integer primary key default 1 check (id = 1),
  rodando_ate  timestamptz,
  ultima_volta timestamptz
);

insert into public.relogio (id) values (1) on conflict (id) do nothing;

alter table public.relogio enable row level security;
-- Nenhuma política: só a service_role (Edge Functions) mexe aqui.
revoke all on public.relogio from anon, authenticated;

-- Tenta pegar a trava. Devolve true se conseguiu (ninguém rodando, ou a volta
-- anterior passou do prazo). Num único UPDATE: duas chamadas ao mesmo tempo
-- não conseguem as duas.
create or replace function public.pegar_relogio(segundos integer default 120)
returns boolean
language sql
security definer
set search_path = public
as $$
  with pegou as (
    update public.relogio
       set rodando_ate = now() + make_interval(secs => segundos),
           ultima_volta = now()
     where id = 1 and (rodando_ate is null or rodando_ate < now())
    returning 1
  )
  select exists (select 1 from pegou)
$$;

create or replace function public.soltar_relogio()
returns void
language sql
security definer
set search_path = public
as $$
  update public.relogio set rodando_ate = null where id = 1
$$;

revoke all on function public.pegar_relogio(integer) from public, anon, authenticated;
revoke all on function public.soltar_relogio() from public, anon, authenticated;
grant execute on function public.pegar_relogio(integer) to service_role;
grant execute on function public.soltar_relogio() to service_role;

commit;

-- ---------------------------------------------------------------------------
-- 4. REALTIME — a lista de agendadas da conversa se atualiza sozinha
-- ---------------------------------------------------------------------------
-- Quando o relógio manda a mensagem, a linha muda para 'enviada' e some da
-- lista acima do campo de texto sem ninguém recarregar a página.

do $$
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    if not exists (select 1 from pg_publication_tables
                   where pubname = 'supabase_realtime'
                     and schemaname = 'public' and tablename = 'mensagens_agendadas') then
      alter publication supabase_realtime add table public.mensagens_agendadas;
    end if;
  end if;
end $$;

notify pgrst, 'reload schema';

-- ============================================================================
-- CONFERÊNCIA (rode depois, separado):
--
--   select count(*) from public.mensagens_agendadas;
--   -- 0, e sem erro: a tabela existe
--
--   select column_name from information_schema.columns
--    where table_name = 'mensagens' and column_name = 'automacao';
--   -- uma linha: automacao
--
--   select * from public.relogio;
--   -- uma linha: id 1, rodando_ate vazio
--
--   select public.pegar_relogio(60);   -- true: pegou a trava
--   select public.pegar_relogio(60);   -- false: já tem uma volta "rodando"
--   select public.soltar_relogio();    -- solta, para o relógio de verdade usar
--
--   select tablename, policyname from pg_policies where tablename = 'mensagens_agendadas';
--   -- uma linha: por_conversa_ler
-- ============================================================================
