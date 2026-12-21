-- ============================================================================
-- Waterfall — Migração 038: campanhas (a mesma mensagem para vários contatos)
-- ============================================================================
-- Rode este arquivo INTEIRO no SQL Editor do Supabase, depois da 037.
-- É idempotente (pode rodar de novo) e NÃO APAGA NADA.
--
-- O que ela traz:
--   1. `campanhas`: o texto (até 3 versões), a foto, o ritmo e a situação.
--   2. `campanha_destinatarios`: uma linha por pessoa, com o que aconteceu
--      com ela (enviada, erro, ignorada, respondeu).
--   3. `whatsapp_descadastros`: quem respondeu SAIR. Vale para TODOS os
--      números e para sempre — é a obrigação da LGPD, e não uma preferência
--      de campanha.
--   4. A foto da campanha no bucket `whatsapp-midia` passa a ser vista por quem
--      vê a campanha (é ela que aparece no balão da conversa).
--
-- QUEM ENVIA: o relógio (`wa-relogio`), uma mensagem por volta no sistema
-- inteiro, com espera sorteada entre uma e outra. A tela nunca envia.
--
-- QUEM ESCREVE: só as Edge Functions (service_role). O navegador LÊ as
-- campanhas dos números que pode usar, e pede para criar, editar, iniciar,
-- pausar e cancelar pela `wa-campanha`, que confere tudo no servidor.
-- ============================================================================

begin;

do $$
begin
  if not exists (select 1 from pg_proc where proname = 'pegar_relogio') then
    raise exception 'ABORTADO: falta o relógio. Rode sql/036_mensagens_agendadas.sql primeiro.';
  end if;
  if not exists (select 1 from pg_proc where proname = 'pode_usar_instancia') then
    raise exception 'ABORTADO: falta pode_usar_instancia(). Rode sql/034_whatsapp_por_usuario.sql primeiro.';
  end if;
end $$;

-- ---------------------------------------------------------------------------
-- 1. CAMPANHAS
-- ---------------------------------------------------------------------------

create table if not exists public.campanhas (
  id                   uuid primary key default gen_random_uuid(),
  nome                 text not null check (length(btrim(nome)) > 0 and length(nome) <= 120),

  -- O número que envia. Uma campanha sai por UM número: é a conversa daquele
  -- número que recebe a mensagem, e é ele que o cliente vê.
  instancia            text not null,

  -- rascunho → enviando ⇄ pausada → concluida; cancelada a partir dos três
  -- primeiros. Quem muda é a `wa-campanha` (e o relógio, ao concluir ou pausar
  -- sozinho), sempre com a situação esperada no WHERE.
  status               text not null default 'rascunho'
                       check (status in ('rascunho', 'enviando', 'pausada', 'concluida', 'cancelada')),

  -- Até 3 versões do texto; o relógio sorteia uma para cada pessoa.
  variacoes            jsonb not null default '[]'::jsonb
                       check (jsonb_typeof(variacoes) = 'array' and jsonb_array_length(variacoes) <= 3),

  -- A foto, no bucket `whatsapp-midia` (campanhas/<id>/...).
  midia_path           text,
  midia_nome           text,

  -- O RITMO. Os limites estão aqui, e não só na tela: nenhum caminho consegue
  -- gravar um intervalo menor que 30 s.
  intervalo_min        integer not null default 30 check (intervalo_min between 30 and 3600),
  intervalo_max        integer not null default 90 check (intervalo_max between 30 and 3600),
  limite_diario        integer not null default 80 check (limite_diario between 1 and 1000),
  so_horario_comercial boolean not null default true,
  rodape_saida         boolean not null default true,

  -- Os filtros usados para montar o público (só registro).
  publico              jsonb not null default '{}'::jsonb,
  -- Lista importada: quando quem criou confirmou que os contatos autorizaram.
  consentimento_em     timestamptz,

  -- Quando pode sair o próximo envio. Vazio = assim que o relógio passar.
  proximo_envio_em     timestamptz,
  -- Por que o relógio pausou sozinho (5 erros seguidos, número desconectado).
  motivo_pausa         text,

  criado_por           uuid references auth.users(id) on delete set null,
  iniciada_em          timestamptz,
  concluida_em         timestamptz,
  criado_em            timestamptz not null default now(),
  atualizado_em        timestamptz not null default now(),

  constraint campanhas_intervalo_ordem check (intervalo_max >= intervalo_min)
);

-- A consulta do relógio: "enviando, com a hora do próximo envio vencida".
create index if not exists campanhas_fila_idx on public.campanhas (status, proximo_envio_em);
create index if not exists campanhas_instancia_idx on public.campanhas (instancia);

drop trigger if exists campanhas_atualizado_em on public.campanhas;
create trigger campanhas_atualizado_em
  before update on public.campanhas
  for each row execute function public.tocar_atualizado_em();

-- ---------------------------------------------------------------------------
-- 2. DESTINATÁRIOS — uma linha por pessoa da campanha
-- ---------------------------------------------------------------------------

create table if not exists public.campanha_destinatarios (
  id            uuid primary key default gen_random_uuid(),
  campanha_id   uuid not null references public.campanhas(id) on delete cascade,

  -- O telefone é a identidade (E.164 sem o '+'), e não a conversa: quem veio
  -- de uma lista importada ainda não tem conversa — ela nasce no envio.
  numero        text not null,
  nome          text,
  conversa_id   uuid references public.conversas(id) on delete set null,
  cliente_id    uuid references public.clientes(id) on delete set null,
  origem        text not null default 'conversa' check (origem in ('conversa', 'importado')),

  -- pendente → enviando → enviada | erro; ignorado = pulado (descadastrado,
  -- número inválido, campanha cancelada) sem contar como envio.
  status        text not null default 'pendente'
                check (status in ('pendente', 'enviando', 'enviada', 'erro', 'ignorado')),
  erro          text,

  -- A mensagem que saiu: é dela que vêm "entregue" e "lida".
  mensagem_id   uuid references public.mensagens(id) on delete set null,
  enviado_em    timestamptz,
  respondido_em timestamptz,

  criado_em     timestamptz not null default now(),
  -- Também diz há quanto tempo a linha está em 'enviando' (ver o relógio).
  atualizado_em timestamptz not null default now(),

  -- A mesma pessoa não entra duas vezes na mesma campanha.
  unique (campanha_id, numero)
);

create index if not exists campanha_destinatarios_fila_idx
  on public.campanha_destinatarios (campanha_id, status, criado_em);
create index if not exists campanha_destinatarios_numero_idx
  on public.campanha_destinatarios (numero, enviado_em);

drop trigger if exists campanha_destinatarios_atualizado_em on public.campanha_destinatarios;
create trigger campanha_destinatarios_atualizado_em
  before update on public.campanha_destinatarios
  for each row execute function public.tocar_atualizado_em();

-- ---------------------------------------------------------------------------
-- 3. DESCADASTROS — quem respondeu SAIR
-- ---------------------------------------------------------------------------

create table if not exists public.whatsapp_descadastros (
  numero            text primary key,            -- E.164, como em conversas
  descadastrado_em  timestamptz not null default now(),
  instancia         text,                        -- por qual número pediu
  campanha_id       uuid references public.campanhas(id) on delete set null
);

-- ---------------------------------------------------------------------------
-- 4. QUEM VÊ O QUÊ
-- ---------------------------------------------------------------------------
-- A campanha é do número: vê quem pode usar o número (a mesma regra das
-- conversas). Nenhuma política de escrita — tudo passa pela `wa-campanha`.

create or replace function public.pode_ver_campanha(alvo uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (select 1 from public.campanhas c
                  where c.id = alvo and public.pode_usar_instancia(c.instancia))
$$;

revoke all on function public.pode_ver_campanha(uuid) from public, anon;
grant execute on function public.pode_ver_campanha(uuid) to authenticated;

alter table public.campanhas enable row level security;
alter table public.campanha_destinatarios enable row level security;
alter table public.whatsapp_descadastros enable row level security;

drop policy if exists por_numero_ler on public.campanhas;
create policy por_numero_ler on public.campanhas
  for select to authenticated
  using (public.pode_usar_instancia(instancia));

drop policy if exists por_campanha_ler on public.campanha_destinatarios;
create policy por_campanha_ler on public.campanha_destinatarios
  for select to authenticated
  using (public.pode_ver_campanha(campanha_id));

-- A lista de descadastrados é lida pela tela para tirar essas pessoas do
-- público antes de criar a campanha. Só o telefone e a data.
drop policy if exists logados_ler on public.whatsapp_descadastros;
create policy logados_ler on public.whatsapp_descadastros
  for select to authenticated
  using (true);

revoke insert, update, delete on public.campanhas from anon, authenticated;
revoke insert, update, delete on public.campanha_destinatarios from anon, authenticated;
revoke insert, update, delete on public.whatsapp_descadastros from anon, authenticated;

-- ---------------------------------------------------------------------------
-- 5. A FOTO DA CAMPANHA NO BALÃO DA CONVERSA
-- ---------------------------------------------------------------------------
-- A mensagem que saiu aponta para campanhas/<id>/imagem-....jpg — um arquivo
-- só para todos os destinatários, em vez de uma cópia por conversa. Antes
-- desta troca, a pasta `campanhas` caía no "senão, só a gestão".

create or replace function public.midia_whatsapp_permitida(caminho text)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select case split_part(caminho, '/', 1)
    when 'mensagens' then
      split_part(caminho, '/', 2) ~ '^[0-9a-f-]{36}$'
      and public.pode_ver_conversa(split_part(caminho, '/', 2)::uuid)
    when 'avatares' then
      exists (select 1 from public.conversas c
               where c.numero = split_part(caminho, '/', 2)
                 and public.pode_usar_instancia(c.instancia))
    when 'campanhas' then
      split_part(caminho, '/', 2) ~ '^[0-9a-f-]{36}$'
      and public.pode_ver_campanha(split_part(caminho, '/', 2)::uuid)
    else public.eh_gestao()
  end
$$;

commit;

-- ---------------------------------------------------------------------------
-- 6. REALTIME — o andamento da campanha se atualiza sozinho
-- ---------------------------------------------------------------------------

do $$
declare t text;
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    foreach t in array array['campanhas', 'campanha_destinatarios'] loop
      if not exists (select 1 from pg_publication_tables
                     where pubname = 'supabase_realtime'
                       and schemaname = 'public' and tablename = t) then
        execute format('alter publication supabase_realtime add table public.%I', t);
      end if;
    end loop;
  end if;
end $$;

notify pgrst, 'reload schema';

-- ============================================================================
-- CONFERÊNCIA (rode depois, separado):
--
--   select count(*) from public.campanhas;                -- 0, sem erro
--   select count(*) from public.campanha_destinatarios;   -- 0, sem erro
--   select count(*) from public.whatsapp_descadastros;    -- 0, sem erro
--
--   select tablename, policyname from pg_policies
--    where tablename in ('campanhas', 'campanha_destinatarios', 'whatsapp_descadastros');
--   -- três linhas
-- ============================================================================
