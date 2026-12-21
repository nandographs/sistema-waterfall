-- ============================================================================
-- INSTALADOR DO BANCO — estrutura completa, sem nenhum dado
-- ============================================================================
-- Gerado por instalacao/gerar.mjs. Para mudar algo, mude lá e gere de novo.
--
-- ANTES: crie o SEU usuário em Authentication → Users → Add user, com
-- "Auto Confirm User" marcado. Todo usuário que existir agora vira GESTÃO.
--
-- DEPOIS: troque o nome da empresa logo abaixo, cole o arquivo INTEIRO no SQL
-- Editor do projeto NOVO e clique em Run.
--
-- É tudo ou nada: se der erro, nada fica pela metade. E ele se recusa a rodar
-- num banco que já tem o sistema — colado por engano no projeto errado, para
-- sem mudar nada.
-- ============================================================================

begin;

select set_config('instalacao.empresa', 'Nome da Empresa', true);   -- <<< TROQUE AQUI

do $$
begin
  if to_regclass('public.clientes') is not null then
    raise exception 'ABORTADO: este banco já tem o sistema instalado. Confira se abriu o projeto NOVO. Nada foi mudado.';
  end if;
  if not exists (select 1 from auth.users) then
    raise exception 'ABORTADO: crie primeiro o seu usuário em Authentication, Users, Add user. Nada foi mudado.';
  end if;
end $$;

-- Permissões de base. Ditas aqui para não depender do padrão do projeto: sem
-- elas, o aplicativo logado não alcança as tabelas. Quem decide o que cada um
-- vê é o RLS, criado mais abaixo.
grant usage on schema public to authenticated, service_role;
alter default privileges in schema public grant all on tables    to authenticated, service_role;
alter default privileges in schema public grant all on sequences to authenticated, service_role;
alter default privileges in schema public grant all on functions to authenticated, service_role;

-- ---- tabelas de base ----
create table public.clientes (
  id                 uuid primary key default gen_random_uuid(),
  nome               text not null,
  telefone           text,
  email              text,
  cpf_cnpj           text,
  endereco           text,
  numero_complemento text,
  bairro             text,
  cidade             text,
  uf                 text,
  cep                text,
  observacoes        text,
  criado_em          timestamptz default now(),
  foto_perfil        text,
  criado_por         text
);
create table public.produtos (
  id                     uuid primary key default gen_random_uuid(),
  nome                   text not null,
  tipo                   text not null,
  valor                  numeric(12,2) not null default 0,
  intervalo_troca_meses  integer,
  aparelho_compativel_id uuid references public.produtos(id) on delete set null,
  criado_em              timestamptz default now(),
  foto                   text
);
create table public.equipamentos (
  id                uuid primary key default gen_random_uuid(),
  cliente_id        uuid references public.clientes(id) on delete set null,
  produto_id        uuid references public.produtos(id) on delete set null,
  data_instalacao   date,
  data_ultima_troca date,
  criado_em         timestamptz default now()
);
create table public.agendamentos (
  id               uuid primary key default gen_random_uuid(),
  cliente_id       uuid references public.clientes(id) on delete set null,
  data             date,
  tipo             text,
  status           text,
  observacoes      text,
  produto_id       uuid references public.produtos(id) on delete set null,
  valor            numeric(12,2) default 0,
  forma_pagamento  text,
  parcelas         integer default 1,
  status_pagamento text,
  venda_id         uuid,
  os_numero        text,
  os_emitida_em    timestamptz,
  criado_em        timestamptz default now(),
  produto_ids      uuid[]
);
create table public.fotos (
  id             uuid primary key default gen_random_uuid(),
  cliente_id     uuid references public.clientes(id) on delete set null,
  agendamento_id uuid references public.agendamentos(id) on delete set null,
  caminho        text not null,
  legenda        text,
  criado_em      timestamptz default now()
);
insert into storage.buckets (id, name, public)
     values ('fotos-clientes', 'fotos-clientes', false)
on conflict (id) do update set public = false;

-- ---- 001_vendas_financeiro ----
create table if not exists public.lancamentos (
  id              uuid primary key default gen_random_uuid(),
  tipo            text        default 'entrada'
                              check (tipo in ('entrada', 'saida')),
  status          text        default 'previsto'
                              check (status in ('previsto', 'realizado')),
  descricao       text,
  categoria       text,
  valor           numeric(12,2) default 0,
  vencimento      date,                 -- quando deve entrar/sair
  data_pagamento  date,                 -- quando de fato entrou/saiu
  forma_pagamento text,
  parcela         integer     default 1,
  parcelas        integer     default 1,
  origem          text        default 'manual'
                              check (origem in ('venda', 'agendamento', 'manual')),
  cliente_id      uuid references public.clientes(id) on delete set null,
  venda_id        uuid,                 -- FK adicionada no passo 4
  agendamento_id  uuid references public.agendamentos(id) on delete set null,
  observacoes     text,
  criado_por      text,
  criado_em       timestamptz not null default now()
);
create index if not exists lancamentos_vencimento_idx     on public.lancamentos (vencimento);
create index if not exists lancamentos_status_tipo_idx    on public.lancamentos (status, tipo);
create index if not exists lancamentos_cliente_idx        on public.lancamentos (cliente_id);
create index if not exists lancamentos_venda_idx          on public.lancamentos (venda_id);
create index if not exists lancamentos_agendamento_idx    on public.lancamentos (agendamento_id);
do $$
begin
  if exists (select 1 from information_schema.tables
             where table_schema = 'public' and table_name = 'vendas')
     and exists (select 1 from information_schema.columns
                 where table_schema = 'public' and table_name = 'vendas'
                   and column_name = 'agendamento_id')
  then
    insert into public.lancamentos (
      id, tipo, status, descricao, categoria, valor,
      vencimento, data_pagamento, forma_pagamento,
      parcela, parcelas, origem, cliente_id, agendamento_id, criado_em
    )
    select
      v.id,
      'entrada',
      case when v.status = 'pago' then 'realizado' else 'previsto' end,
      coalesce(p.nome, 'Serviço'),
      'venda',
      coalesce(v.valor, 0),
      v.data,
      case when v.status = 'pago' then v.data end,
      v.forma_pagamento,
      1,
      greatest(coalesce(v.parcelas, 1), 1),
      case when v.agendamento_id is not null then 'agendamento' else 'venda' end,
      v.cliente_id,
      v.agendamento_id,
      coalesce(v.criado_em, now())
    from public.vendas v
    left join public.produtos p on p.id = v.produto_id
    where not exists (select 1 from public.lancamentos l where l.id = v.id);
  end if;
end $$;
do $$
begin
  if exists (select 1 from information_schema.columns
             where table_schema = 'public' and table_name = 'vendas'
               and column_name = 'agendamento_id')
  then
    alter table public.vendas rename to vendas_legado;
  end if;
end $$;
create table if not exists public.vendas (
  id                    uuid primary key default gen_random_uuid(),
  numero                text,                               -- "PEDIDO Nº" do documento
  cliente_id            uuid        references public.clientes(id) on delete set null,
  data                  date,
  validade_dias         integer,                            -- validade da proposta
  tipo                  text        default 'venda'
                                    check (tipo in ('venda', 'orcamento')),
  canal                 text        check (canal in ('loja', 'whatsapp', 'telefone', 'externo')),
  status                text        default 'proposta'
                                    check (status in ('proposta', 'confirmada', 'cancelada')),
  subtotal              numeric(12,2) default 0,
  desconto              numeric(12,2) default 0,
  frete                 numeric(12,2) default 0,
  total                 numeric(12,2) default 0,
  forma_pagamento       text        default 'pix',
  condicao              text        default 'a_vista'
                                    check (condicao in ('a_vista', 'parcelado')),
  entrada               numeric(12,2) default 0,
  parcelas              integer     default 1,
  primeiro_vencimento   date,
  consultor             text,
  consultor_telefone    text,
  distribuidor          text,
  distribuidor_telefone text,
  entrega_tipo          text        check (entrega_tipo in ('retirada', 'endereco_cliente', 'outro')),
  entrega_endereco      text,
  entrega_previsao      date,
  observacoes           text,
  pedido_numero         text,
  pedido_emitido_em     timestamptz,
  criado_por            text,
  criado_em             timestamptz not null default now()
);
create index if not exists vendas_cliente_idx on public.vendas (cliente_id);
create index if not exists vendas_data_idx    on public.vendas (data);
create index if not exists vendas_status_idx  on public.vendas (status);
create table if not exists public.venda_itens (
  id             uuid primary key default gen_random_uuid(),
  venda_id       uuid        not null references public.vendas(id) on delete cascade,
  produto_id     uuid        references public.produtos(id) on delete set null,
  descricao      text,
  quantidade     numeric(12,3) default 1,
  valor_unitario numeric(12,2) default 0,
  desconto       numeric(12,2) default 0,
  valor_total    numeric(12,2) default 0,
  ordem          integer     default 0,
  criado_em      timestamptz not null default now()
);
create index if not exists venda_itens_venda_idx on public.venda_itens (venda_id);
do $$
begin
  if not exists (select 1 from information_schema.table_constraints
                 where constraint_schema = 'public'
                   and constraint_name = 'lancamentos_venda_id_fkey')
  then
    alter table public.lancamentos
      add constraint lancamentos_venda_id_fkey
      foreign key (venda_id) references public.vendas(id) on delete cascade;
  end if;
end $$;
alter table public.agendamentos
  add column if not exists lancamento_id uuid references public.lancamentos(id) on delete set null;
update public.agendamentos a
   set lancamento_id = a.venda_id
 where a.lancamento_id is null
   and a.venda_id is not null
   and exists (select 1 from public.lancamentos l where l.id = a.venda_id);
alter table public.agendamentos
  add column if not exists venda_origem_id uuid references public.vendas(id) on delete set null;
alter table public.lancamentos  enable row level security;
alter table public.vendas       enable row level security;
alter table public.venda_itens  enable row level security;
do $$
declare t text;
begin
  foreach t in array array['lancamentos', 'vendas', 'venda_itens'] loop
    if not exists (select 1 from pg_policies
                   where schemaname = 'public' and tablename = t
                     and policyname = 'acesso_autenticado')
    then
      execute format(
        'create policy acesso_autenticado on public.%I
           for all to authenticated using (true) with check (true)', t);
    end if;
  end loop;
end $$;

-- ---- 002_codigo_produto ----
alter table public.produtos
  add column if not exists codigo text;
create index if not exists produtos_codigo_idx on public.produtos (codigo);

-- ---- 003_conclusao_agendamento ----
alter table public.agendamentos
  add column if not exists concluido_em date;
update public.agendamentos
   set concluido_em = data
 where status = 'concluido'
   and concluido_em is null
   and data is not null;

-- ---- 004_rls_produtos ----
alter table public.produtos enable row level security;
do $$
begin
  if not exists (select 1 from pg_policies
                 where schemaname = 'public' and tablename = 'produtos'
                   and policyname = 'acesso_autenticado')
  then
    create policy acesso_autenticado on public.produtos
      for all to authenticated using (true) with check (true);
  end if;
end $$;

-- ---- 005_agenda_atividades ----
create table if not exists public.atividades (
  id            uuid primary key default gen_random_uuid(),
  data          date,                 -- o dia a que ela pertence
  hora          time,                 -- NULL = "sem horário", vai para o fim do dia
  duracao_min   integer,              -- opcional; usado na sincronia com o Google
  tipo          text default 'ligacao'
                check (tipo in ('ligacao', 'whatsapp', 'email', 'visita', 'reuniao', 'tarefa', 'nota')),
  titulo        text,
  descricao     text,                 -- o que foi dito / o que precisa ser feito
  status        text default 'pendente'
                check (status in ('pendente', 'concluida', 'cancelada')),
  resultado     text
                check (resultado in ('sucesso', 'retornar', 'sem_resposta', 'recusado')),
  concluida_em  date,                 -- quando foi de fato feita (pode diferir de `data`)
  cliente_id    uuid references public.clientes(id) on delete set null,
  responsavel   text,                 -- quem tem que fazer
  criado_por    text,
  origem_atividade_id uuid references public.atividades(id) on delete set null,
  agendamento_id      uuid references public.agendamentos(id) on delete set null,
  venda_id            uuid references public.vendas(id) on delete set null,
  google_event_id text,
  sincronizado_em timestamptz,
  criado_em     timestamptz not null default now(),
  atualizado_em timestamptz not null default now()
);
create index if not exists atividades_data_idx      on public.atividades (data);
create index if not exists atividades_cliente_idx   on public.atividades (cliente_id);
create index if not exists atividades_origem_idx    on public.atividades (origem_atividade_id);
create index if not exists atividades_pendentes_idx on public.atividades (data) where status = 'pendente';
create or replace function public.tocar_atualizado_em()
returns trigger language plpgsql as $$
begin
  new.atualizado_em = now();
  return new;
end $$;
drop trigger if exists atividades_atualizado_em on public.atividades;
create trigger atividades_atualizado_em
  before update on public.atividades
  for each row execute function public.tocar_atualizado_em();
alter table public.agendamentos
  add column if not exists hora time;
alter table public.agendamentos
  add column if not exists origem_atividade_id uuid references public.atividades(id) on delete set null;
alter table public.agendamentos
  add column if not exists google_event_id text;
alter table public.vendas
  add column if not exists origem_atividade_id uuid references public.atividades(id) on delete set null;
create index if not exists agendamentos_origem_idx on public.agendamentos (origem_atividade_id);
create index if not exists vendas_origem_idx       on public.vendas (origem_atividade_id);
alter table public.atividades enable row level security;
do $$
begin
  if not exists (select 1 from pg_policies
                 where schemaname = 'public' and tablename = 'atividades'
                   and policyname = 'acesso_autenticado')
  then
    create policy acesso_autenticado on public.atividades
      for all to authenticated using (true) with check (true);
  end if;
end $$;

-- ---- 006_lancar_financeiro ----
alter table public.agendamentos
  add column if not exists lancar_financeiro boolean not null default true;
alter table public.vendas
  add column if not exists lancar_financeiro boolean not null default true;

-- ---- 007_seguranca_rls ----
do $$
declare
  t text;
  tabelas text[] := array[
    'clientes', 'produtos', 'equipamentos', 'agendamentos',
    'vendas', 'venda_itens', 'lancamentos', 'atividades', 'fotos'
  ];
begin
  foreach t in array tabelas loop
    if not exists (select 1 from information_schema.tables
                   where table_schema = 'public' and table_name = t) then
      raise notice 'Tabela public.% nao existe -- ignorada.', t;
      continue;
    end if;
    execute format('alter table public.%I enable row level security', t);
    if not exists (select 1 from pg_policies
                   where schemaname = 'public' and tablename = t
                     and policyname = 'acesso_autenticado') then
      execute format(
        'create policy acesso_autenticado on public.%I
           for all to authenticated using (true) with check (true)', t);
      raise notice 'Politica criada em public.%', t;
    end if;
  end loop;
end $$;
revoke all on all tables    in schema public from anon;
revoke all on all sequences in schema public from anon;
revoke all on all functions in schema public from anon;
alter default privileges in schema public revoke all on tables    from anon;
alter default privileges in schema public revoke all on sequences from anon;
alter default privileges in schema public revoke all on functions from anon;
do $$
begin
  if exists (select 1 from information_schema.tables
             where table_schema = 'public' and table_name = 'vendas_legado') then
    alter table public.vendas_legado enable row level security;
  end if;
end $$;
update storage.buckets set public = false where id = 'fotos-clientes';
do $$
declare
  politicas text[] := array['fotos_ler', 'fotos_enviar', 'fotos_atualizar', 'fotos_remover'];
  acoes     text[] := array['select', 'insert', 'update', 'delete'];
  i int;
begin
  for i in 1 .. array_length(politicas, 1) loop
    if not exists (select 1 from pg_policies
                   where schemaname = 'storage' and tablename = 'objects'
                     and policyname = politicas[i]) then
      if acoes[i] = 'insert' then
        execute format(
          'create policy %I on storage.objects for insert to authenticated
             with check (bucket_id = %L)', politicas[i], 'fotos-clientes');
      elsif acoes[i] = 'update' then
        execute format(
          'create policy %I on storage.objects for update to authenticated
             using (bucket_id = %L) with check (bucket_id = %L)',
          politicas[i], 'fotos-clientes', 'fotos-clientes');
      else
        execute format(
          'create policy %I on storage.objects for %s to authenticated
             using (bucket_id = %L)', politicas[i], acoes[i], 'fotos-clientes');
      end if;
      raise notice 'Politica de Storage criada: %', politicas[i];
    end if;
  end loop;
end $$;

-- ---- 008_limpar_politicas ----
do $$
declare
  t text;
  p text;
  tabelas text[] := array['clientes', 'agendamentos', 'equipamentos', 'fotos', 'produtos'];
begin
  foreach t in array tabelas loop
    if not exists (select 1 from pg_policies
                   where schemaname = 'public' and tablename = t
                     and policyname = 'acesso_autenticado') then
      raise exception
        'ABORTADO: public.% nao tem a politica acesso_autenticado. Rode sql/007_seguranca_rls.sql primeiro.', t;
    end if;
    for p in select policyname from pg_policies
              where schemaname = 'public' and tablename = t
                and policyname <> 'acesso_autenticado'
    loop
      execute format('drop policy %I on public.%I', p, t);
      raise notice 'Removida a politica "%" de public.%', p, t;
    end loop;
  end loop;
end $$;
do $$
declare p text;
begin
  for p in select policyname from pg_policies
            where schemaname = 'public' and tablename = 'vendas_legado'
  loop
    execute format('drop policy %I on public.vendas_legado', p);
    raise notice 'Removida a politica "%" de vendas_legado.', p;
  end loop;
end $$;

-- ---- 009_crm_oportunidades ----
create table if not exists public.oportunidades (
  id             uuid primary key default gen_random_uuid(),
  cliente_id     uuid references public.clientes(id) on delete set null,
  titulo         text,                    -- "Purificador para a cozinha"
  etapa          text default 'novo'
                 check (etapa in ('novo', 'contato', 'proposta', 'negociacao', 'ganho', 'perdido')),
  valor_estimado numeric(12,2) default 0, -- somado por coluna = o valor do funil
  produto_id     uuid references public.produtos(id) on delete set null,
  canal          text check (canal in ('indicacao', 'whatsapp', 'instagram', 'loja', 'telefone', 'site', 'outro')),
  responsavel    text,
  data_prevista  date,                    -- previsão de fechamento
  observacoes    text,
  ordem          numeric(20,10) default 1000,
  motivo_perda   text,
  fechada_em     date,
  venda_id       uuid references public.vendas(id) on delete set null,
  origem_atividade_id uuid references public.atividades(id) on delete set null,
  criado_por     text,
  criado_em      timestamptz not null default now(),
  atualizado_em  timestamptz not null default now()
);
create index if not exists oportunidades_etapa_idx   on public.oportunidades (etapa, ordem);
create index if not exists oportunidades_cliente_idx on public.oportunidades (cliente_id);
create index if not exists oportunidades_origem_idx  on public.oportunidades (origem_atividade_id);
create index if not exists oportunidades_abertas_idx on public.oportunidades (data_prevista)
  where etapa not in ('ganho', 'perdido');
drop trigger if exists oportunidades_atualizado_em on public.oportunidades;
create trigger oportunidades_atualizado_em
  before update on public.oportunidades
  for each row execute function public.tocar_atualizado_em();
alter table public.vendas
  add column if not exists oportunidade_id uuid references public.oportunidades(id) on delete set null;
alter table public.atividades
  add column if not exists oportunidade_id uuid references public.oportunidades(id) on delete set null;
create index if not exists vendas_oportunidade_idx     on public.vendas (oportunidade_id);
create index if not exists atividades_oportunidade_idx on public.atividades (oportunidade_id);
alter table public.oportunidades enable row level security;
do $$
begin
  if not exists (select 1 from pg_policies
                 where schemaname = 'public' and tablename = 'oportunidades'
                   and policyname = 'acesso_autenticado')
  then
    create policy acesso_autenticado on public.oportunidades
      for all to authenticated using (true) with check (true);
  end if;
end $$;

-- ---- 010_whatsapp ----
create table if not exists public.conversas (
  id             uuid primary key default gen_random_uuid(),
  numero         text not null unique,
  cliente_id     uuid references public.clientes(id) on delete set null,
  nome_whatsapp  text,                    -- nome do perfil, quando o WhatsApp manda
  instancia      text default 'waterfall',-- qual número SEU atendeu
  ultima_em      timestamptz,
  ultima_previa  text,
  nao_lidas      integer default 0,
  arquivada      boolean default false,
  criado_em      timestamptz not null default now(),
  atualizado_em  timestamptz not null default now()
);
create index if not exists conversas_cliente_idx  on public.conversas (cliente_id);
create index if not exists conversas_recentes_idx on public.conversas (ultima_em desc);
drop trigger if exists conversas_atualizado_em on public.conversas;
create trigger conversas_atualizado_em
  before update on public.conversas
  for each row execute function public.tocar_atualizado_em();
create table if not exists public.mensagens (
  id             uuid primary key default gen_random_uuid(),
  conversa_id    uuid not null references public.conversas(id) on delete cascade,
  wa_message_id  text unique,
  direcao        text check (direcao in ('entrada', 'saida')),
  tipo           text default 'texto'
                 check (tipo in ('texto', 'imagem', 'audio', 'video', 'documento', 'outro')),
  texto          text,
  midia_path     text,
  midia_nome     text,
  status         text default 'enviada'
                 check (status in ('pendente', 'enviada', 'entregue', 'lida', 'falhou')),
  erro           text,                    -- motivo, quando status = 'falhou'
  oportunidade_id uuid references public.oportunidades(id) on delete set null,
  enviado_por     text,                   -- usuário do sistema que mandou
  ocorrido_em    timestamptz,             -- carimbo do WhatsApp (não o nosso)
  criado_em      timestamptz not null default now()
);
create index if not exists mensagens_conversa_idx     on public.mensagens (conversa_id, ocorrido_em);
create index if not exists mensagens_oportunidade_idx on public.mensagens (oportunidade_id);
create index if not exists mensagens_falhas_idx       on public.mensagens (criado_em)
  where status = 'falhou';
alter table public.conversas enable row level security;
alter table public.mensagens enable row level security;
do $$
declare t text;
begin
  foreach t in array array['conversas', 'mensagens'] loop
    if not exists (select 1 from pg_policies
                   where schemaname = 'public' and tablename = t
                     and policyname = 'acesso_autenticado')
    then
      execute format(
        'create policy acesso_autenticado on public.%I
           for all to authenticated using (true) with check (true)', t);
    end if;
  end loop;
end $$;
insert into storage.buckets (id, name, public)
     values ('whatsapp-midia', 'whatsapp-midia', false)
on conflict (id) do update set public = false;
do $$
declare
  politicas text[] := array['wa_midia_ler', 'wa_midia_enviar', 'wa_midia_atualizar', 'wa_midia_remover'];
  acoes     text[] := array['select', 'insert', 'update', 'delete'];
  i int;
begin
  for i in 1 .. array_length(politicas, 1) loop
    if not exists (select 1 from pg_policies
                   where schemaname = 'storage' and tablename = 'objects'
                     and policyname = politicas[i]) then
      if acoes[i] = 'insert' then
        execute format(
          'create policy %I on storage.objects for insert to authenticated
             with check (bucket_id = %L)', politicas[i], 'whatsapp-midia');
      elsif acoes[i] = 'update' then
        execute format(
          'create policy %I on storage.objects for update to authenticated
             using (bucket_id = %L) with check (bucket_id = %L)',
          politicas[i], 'whatsapp-midia', 'whatsapp-midia');
      else
        execute format(
          'create policy %I on storage.objects for %s to authenticated
             using (bucket_id = %L)', politicas[i], acoes[i], 'whatsapp-midia');
      end if;
      raise notice 'Politica de Storage criada: %', politicas[i];
    end if;
  end loop;
end $$;
do $$
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    if not exists (select 1 from pg_publication_tables
                   where pubname = 'supabase_realtime'
                     and schemaname = 'public' and tablename = 'mensagens') then
      alter publication supabase_realtime add table public.mensagens;
    end if;
    if not exists (select 1 from pg_publication_tables
                   where pubname = 'supabase_realtime'
                     and schemaname = 'public' and tablename = 'conversas') then
      alter publication supabase_realtime add table public.conversas;
    end if;
  end if;
end $$;

-- ---- 011_leads_whatsapp ----
alter table public.oportunidades
  add column if not exists conversa_id uuid references public.conversas(id) on delete set null;
alter table public.oportunidades
  add column if not exists contato_nome text;
alter table public.oportunidades
  add column if not exists contato_telefone text;      -- E.164, como em conversas
create index if not exists oportunidades_conversa_idx on public.oportunidades (conversa_id);
create index if not exists oportunidades_leads_idx on public.oportunidades (criado_em)
  where cliente_id is null;

-- ---- 012_avatar_whatsapp ----
alter table public.conversas
  add column if not exists avatar_path text,
  add column if not exists avatar_id text,
  add column if not exists avatar_em timestamptz,
  add column if not exists avatar_ausente boolean default false;
create index if not exists conversas_avatar_pendente_idx
  on public.conversas (avatar_em nulls first)
  where avatar_ausente is not true;

-- ---- 014_notas_na_conversa ----
alter table public.atividades
  add column if not exists conversa_id uuid references public.conversas(id) on delete set null,
  add column if not exists oportunidade_id uuid references public.oportunidades(id) on delete set null;
create index if not exists atividades_conversa_idx     on public.atividades (conversa_id);
create index if not exists atividades_oportunidade_idx on public.atividades (oportunidade_id);

-- ---- 015_pagamentos_da_venda ----
alter table public.vendas
  add column if not exists pagamentos jsonb default '[]'::jsonb;
comment on column public.vendas.pagamentos is
  'Formas de pagamento da venda: [{forma, valor, parcelas, primeiroVencimento, entrada}]. '
  'Cada uma gera as suas parcelas em lancamentos, com a forma dela. '
  'Lista vazia = usar a condição antiga (forma_pagamento/condicao/entrada/parcelas).';

-- ---- 016_telefones_e_conjuge ----
alter table public.clientes
  add column if not exists telefones         jsonb default '[]'::jsonb,
  add column if not exists conjuge_nome      text,
  add column if not exists conjuge_telefone  text,
  add column if not exists conjuge_cpf       text,
  add column if not exists conjuge_nascimento date;
comment on column public.clientes.telefones is
  'Telefones do cliente: [{numero, rotulo}]. O primeiro é o principal e espelha '
  'a coluna `telefone`, que o WhatsApp e os documentos continuam lendo. '
  'Lista vazia = usar só a coluna `telefone`.';
comment on column public.clientes.conjuge_nome is
  'Cônjuge/companheiro(a): quem assina junto e quem costuma receber o técnico.';

-- ---- 017_nascimento_do_cliente ----
alter table public.clientes
  add column if not exists nascimento date;
comment on column public.clientes.nascimento is
  'Data de nascimento do titular. Preenche o campo correspondente do Pedido de Venda.';

-- ---- 019_conta_salario ----
create table if not exists public.funcionarios (
  id             uuid primary key default gen_random_uuid(),
  nome           text,
  cargo          text,
  telefone       text,
  salario        numeric(12,2) default 0,
  dia_pagamento  integer,               -- dia do mês em que costuma cair (1..31)
  admissao       date,
  ativo          boolean not null default true,
  observacoes    text,
  criado_por     text,
  criado_em      timestamptz not null default now()
);
create index if not exists funcionarios_ativo_idx on public.funcionarios (ativo);
alter table public.lancamentos
  add column if not exists funcionario_id uuid references public.funcionarios(id) on delete set null;
alter table public.lancamentos
  add column if not exists competencia text;
create index if not exists lancamentos_funcionario_idx on public.lancamentos (funcionario_id, competencia);
alter table public.funcionarios enable row level security;
do $$
begin
  if not exists (select 1 from pg_policies
                 where schemaname = 'public' and tablename = 'funcionarios'
                   and policyname = 'acesso_autenticado')
  then
    create policy acesso_autenticado on public.funcionarios
      for all to authenticated using (true) with check (true);
  end if;
end $$;

-- ---- 020_produtos_tipo_cor_unidade ----
alter table public.produtos
  add column if not exists cor text;
alter table public.produtos
  add column if not exists unidade text default 'un';
update public.produtos set unidade = 'un' where unidade is null;
do $$
declare
  nome_constraint text;
begin
  for nome_constraint in
    select con.conname
      from pg_constraint con
      join pg_class cls on cls.oid = con.conrelid
      join pg_namespace ns on ns.oid = cls.relnamespace
     where ns.nspname = 'public'
       and cls.relname = 'produtos'
       and con.contype = 'c'
       and pg_get_constraintdef(con.oid) ilike '%tipo%'
  loop
    execute format('alter table public.produtos drop constraint %I', nome_constraint);
  end loop;
end $$;
alter table public.produtos
  add constraint produtos_tipo_check
  check (tipo in ('aparelho', 'refil', 'acessorio', 'outro'));
alter table public.venda_itens
  add column if not exists unidade text default 'un';
update public.venda_itens set unidade = 'un' where unidade is null;

-- ---- 021_taxa_do_cartao ----
alter table public.agendamentos
  add column if not exists taxa_cartao numeric(5,2) default 0;
comment on column public.agendamentos.taxa_cartao is
  'Taxa do cartão em % (só quando forma_pagamento = cartao). As parcelas entram líquidas no financeiro.';

-- ---- 022_intervalo_troca_combinado ----
alter table public.vendas
  add column if not exists intervalo_troca_meses integer check (intervalo_troca_meses > 0);
alter table public.agendamentos
  add column if not exists intervalo_troca_meses integer check (intervalo_troca_meses > 0);
alter table public.equipamentos
  add column if not exists intervalo_troca_meses integer check (intervalo_troca_meses > 0);
comment on column public.vendas.intervalo_troca_meses is
  'Meses entre trocas de refil combinados nesta venda. Vale mais que o intervalo do refil.';
comment on column public.agendamentos.intervalo_troca_meses is
  'Intervalo combinado herdado da venda; ao concluir, a próxima troca é agendada com ele.';
comment on column public.equipamentos.intervalo_troca_meses is
  'Intervalo combinado para este equipamento. Vazio = padrão do refil.';

-- ---- 023_autor_do_agendamento ----
alter table public.agendamentos
  add column if not exists criado_por text;
alter table public.agendamentos
  add column if not exists automatico boolean not null default false;
comment on column public.agendamentos.criado_por is
  'Usuário logado quando o agendamento foi criado (no automático, quem disparou a ação).';
comment on column public.agendamentos.automatico is
  'true quando o agendamento foi criado pelo sistema (venda, troca de refil programada).';

-- ---- 024_reagendamento ----
alter table public.agendamentos
  add column if not exists reagendado_para_id uuid references public.agendamentos(id) on delete set null;
alter table public.agendamentos
  add column if not exists reagendado_de_id uuid references public.agendamentos(id) on delete set null;
alter table public.agendamentos
  add column if not exists motivo_reagendamento text;
create index if not exists agendamentos_reagendado_de_idx
  on public.agendamentos (reagendado_de_id);
do $$
declare
  restricao record;
begin
  for restricao in
    select conname
      from pg_constraint
     where conrelid = 'public.agendamentos'::regclass
       and contype = 'c'
       and pg_get_constraintdef(oid) ~ '\mstatus\M'
  loop
    execute format('alter table public.agendamentos drop constraint %I', restricao.conname);
  end loop;
  alter table public.agendamentos
    add constraint agendamentos_status_check
    check (status is null or status in ('agendado', 'concluido', 'cancelado', 'reagendado'));
end $$;
comment on column public.agendamentos.reagendado_para_id is
  'No registro antigo: o serviço novo que nasceu do reagendamento.';
comment on column public.agendamentos.reagendado_de_id is
  'No registro novo: o serviço original, que ficou no dia em que estava marcado.';
comment on column public.agendamentos.motivo_reagendamento is
  'Por que o serviço saiu do dia original (opcional).';

-- ---- 025_compatibilidade_e_quantidade ----
alter table public.produtos
  add column if not exists compativeis_ids uuid[] default '{}'::uuid[];
update public.produtos set compativeis_ids = '{}'::uuid[] where compativeis_ids is null;
comment on column public.produtos.compativeis_ids is
  'Produtos compatíveis com este (refis de um aparelho, aparelhos de um refil). Simétrica: se A tem B, B tem A.';
update public.produtos r
   set compativeis_ids = array_append(coalesce(r.compativeis_ids, '{}'::uuid[]), r.aparelho_compativel_id)
 where r.aparelho_compativel_id is not null
   and not (coalesce(r.compativeis_ids, '{}'::uuid[]) @> array[r.aparelho_compativel_id]);
update public.produtos a
   set compativeis_ids = array_append(coalesce(a.compativeis_ids, '{}'::uuid[]), r.id)
  from public.produtos r
 where r.aparelho_compativel_id = a.id
   and not (coalesce(a.compativeis_ids, '{}'::uuid[]) @> array[r.id]);
alter table public.agendamentos
  add column if not exists produto_quantidades jsonb default '{}'::jsonb;
update public.agendamentos set produto_quantidades = '{}'::jsonb where produto_quantidades is null;
comment on column public.agendamentos.produto_quantidades is
  'Quantidade de cada produto do serviço: { "<produto_id>": <quantidade> }. Ausente = 1.';

-- ---- 026_servico_do_equipamento ----
alter table public.agendamentos
  add column if not exists equipamento_id uuid references public.equipamentos(id) on delete set null;
create index if not exists agendamentos_equipamento_idx
  on public.agendamentos (equipamento_id);
comment on column public.agendamentos.equipamento_id is
  'O equipamento da ficha do cliente em que o serviço foi feito (opcional).';

-- ---- 027_etapas_do_crm ----
do $$
declare
  regra text;
begin
  for regra in
    select conname
      from pg_constraint
     where conrelid = 'public.oportunidades'::regclass
       and contype = 'c'
       and pg_get_constraintdef(oid) ilike '%etapa%'
  loop
    execute format('alter table public.oportunidades drop constraint %I', regra);
  end loop;
end $$;
update public.oportunidades o
   set etapa = 'contato',
       ordem = coalesce((select max(c.ordem) from public.oportunidades c where c.etapa = 'contato'), 0)
               + n.posicao * 1000
  from (
    select id, row_number() over (order by ordem, criado_em) as posicao
      from public.oportunidades
     where etapa = 'novo'
  ) n
 where o.id = n.id;
alter table public.oportunidades
  alter column etapa set default 'contato';
alter table public.oportunidades
  add constraint oportunidades_etapa_check
  check (etapa in ('contato', 'agendado', 'sem_resposta', 'adiado',
                   'proposta', 'negociacao', 'ganho', 'perdido'));

-- ---- 028_cliente_inativo ----
alter table public.clientes
  add column if not exists inativo_em date,
  add column if not exists motivo_inativacao text,
  add column if not exists obs_inativacao text;
comment on column public.clientes.inativo_em is
  'Data em que o cliente foi inativado. Vazio = cliente ativo.';
comment on column public.clientes.motivo_inativacao is
  'Por que o cliente foi inativado (mudou, concorrente, retirou, sem_contato, faleceu, outro).';
comment on column public.clientes.obs_inativacao is
  'Observação livre sobre a inativação.';

-- ---- 029_whatsapp_confiavel ----
create table if not exists public.whatsapp_estado (
  instancia         text primary key,          -- 'waterfall'
  conectado         boolean default false,
  nome              text,                      -- nome do perfil do número pareado
  motivo            text,                      -- por que caiu, quando a Evolution diz
  ultimo_evento_em  timestamptz,
  ultima_verificacao_em timestamptz,
  historico_mensagens integer default 0,
  atualizado_em     timestamptz not null default now()
);
drop trigger if exists whatsapp_estado_atualizado_em on public.whatsapp_estado;
create trigger whatsapp_estado_atualizado_em
  before update on public.whatsapp_estado
  for each row execute function public.tocar_atualizado_em();
alter table public.whatsapp_estado enable row level security;
do $$
begin
  if not exists (select 1 from pg_policies
                 where schemaname = 'public' and tablename = 'whatsapp_estado'
                   and policyname = 'acesso_autenticado') then
    create policy acesso_autenticado on public.whatsapp_estado
      for all to authenticated using (true) with check (true);
  end if;
end $$;
alter table public.mensagens
  add column if not exists editada_em timestamptz,
  add column if not exists apagada_em timestamptz;

-- ---- 030_perfis_e_unidades ----
create table if not exists public.unidades (
  id             uuid primary key default gen_random_uuid(),
  nome           text not null,
  tipo           text not null check (tipo in ('casa', 'distribuidor')),
  ativa          boolean not null default true,
  criado_em      timestamptz not null default now(),
  atualizado_em  timestamptz not null default now()
);
create unique index if not exists unidades_uma_casa
  on public.unidades ((true)) where tipo = 'casa';
drop trigger if exists unidades_atualizado_em on public.unidades;
create trigger unidades_atualizado_em
  before update on public.unidades
  for each row execute function public.tocar_atualizado_em();
insert into public.unidades (nome, tipo)
select current_setting('instalacao.empresa'), 'casa'
 where not exists (select 1 from public.unidades where tipo = 'casa');
create table if not exists public.perfis (
  user_id        uuid primary key references auth.users(id) on delete cascade,
  nome           text,
  papel          text check (papel in ('gestao', 'distribuidor')),
  unidade_id     uuid references public.unidades(id) on delete restrict,
  ativo          boolean not null default true,
  criado_em      timestamptz not null default now(),
  atualizado_em  timestamptz not null default now(),
  constraint perfis_papel_com_unidade check (papel is null or unidade_id is not null)
);
create index if not exists perfis_unidade_idx on public.perfis (unidade_id);
drop trigger if exists perfis_atualizado_em on public.perfis;
create trigger perfis_atualizado_em
  before update on public.perfis
  for each row execute function public.tocar_atualizado_em();
insert into public.perfis (user_id, nome, papel, unidade_id)
select u.id,
       coalesce(nullif(u.raw_user_meta_data->>'nome', ''),
                nullif(u.raw_user_meta_data->>'display_name', ''),
                split_part(u.email, '@', 1)),
       'gestao',
       (select id from public.unidades where tipo = 'casa')
  from auth.users u
on conflict (user_id) do nothing;
create or replace function public.criar_perfil_do_usuario()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  insert into public.perfis (user_id, nome)
  values (new.id,
          coalesce(nullif(new.raw_user_meta_data->>'nome', ''),
                   nullif(new.raw_user_meta_data->>'display_name', ''),
                   split_part(new.email, '@', 1)))
  on conflict (user_id) do nothing;
  return new;
end $$;
drop trigger if exists criar_perfil_do_usuario on auth.users;
create trigger criar_perfil_do_usuario
  after insert on auth.users
  for each row execute function public.criar_perfil_do_usuario();
create or replace function public.manter_um_gestor()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if not exists (select 1 from public.perfis where papel = 'gestao' and ativo) then
    raise exception 'O sistema precisa de pelo menos um usuário da gestão ativo.';
  end if;
  return null;
end $$;
drop trigger if exists manter_um_gestor on public.perfis;
create trigger manter_um_gestor
  after update or delete on public.perfis
  for each statement execute function public.manter_um_gestor();
create or replace function public.eh_gestao()
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (select 1 from public.perfis
                  where user_id = auth.uid() and papel = 'gestao' and ativo)
$$;
create or replace function public.minha_unidade()
returns uuid
language sql
stable
security definer
set search_path = public
as $$
  select unidade_id from public.perfis
   where user_id = auth.uid() and papel is not null and ativo
$$;
revoke execute on function public.eh_gestao()               from public;
revoke execute on function public.minha_unidade()           from public;
revoke execute on function public.criar_perfil_do_usuario() from public;
revoke execute on function public.manter_um_gestor()        from public;
grant  execute on function public.eh_gestao()     to authenticated;
grant  execute on function public.minha_unidade() to authenticated;
alter table public.unidades enable row level security;
alter table public.perfis   enable row level security;
revoke all on public.unidades from anon;
revoke all on public.perfis   from anon;
do $$
begin
  if not exists (select 1 from pg_policies where schemaname = 'public'
                   and tablename = 'perfis' and policyname = 'perfis_ler') then
    create policy perfis_ler on public.perfis
      for select to authenticated
      using (user_id = auth.uid() or public.eh_gestao());
  end if;
  if not exists (select 1 from pg_policies where schemaname = 'public'
                   and tablename = 'perfis' and policyname = 'perfis_gestao') then
    create policy perfis_gestao on public.perfis
      for all to authenticated
      using (public.eh_gestao()) with check (public.eh_gestao());
  end if;
  if not exists (select 1 from pg_policies where schemaname = 'public'
                   and tablename = 'unidades' and policyname = 'unidades_ler') then
    create policy unidades_ler on public.unidades
      for select to authenticated
      using (id = public.minha_unidade() or public.eh_gestao());
  end if;
  if not exists (select 1 from pg_policies where schemaname = 'public'
                   and tablename = 'unidades' and policyname = 'unidades_gestao') then
    create policy unidades_gestao on public.unidades
      for all to authenticated
      using (public.eh_gestao()) with check (public.eh_gestao());
  end if;
end $$;

-- ---- 031_dados_por_unidade ----
do $$
begin
  if not exists (select 1 from public.perfis where papel = 'gestao' and ativo) then
    raise exception
      'ABORTADO: nenhum usuario da gestao ativo em public.perfis. Rode sql/030_perfis_e_unidades.sql e confira.';
  end if;
end $$;
do $$
declare
  t text;
  casa uuid := (select id from public.unidades where tipo = 'casa');
  tabelas text[] := array[
    'clientes', 'equipamentos', 'agendamentos', 'oportunidades',
    'vendas', 'venda_itens', 'lancamentos', 'atividades', 'fotos'
  ];
begin
  foreach t in array tabelas loop
    if not exists (select 1 from information_schema.columns
                    where table_schema = 'public' and table_name = t
                      and column_name = 'unidade_id') then
      execute format(
        'alter table public.%I add column unidade_id uuid not null default %L
           references public.unidades(id)', t, casa);
      execute format('alter table public.%I alter column unidade_id drop default', t);
      raise notice 'unidade_id criada em public.%', t;
    end if;
    execute format(
      'create index if not exists %I on public.%I (unidade_id)', t || '_unidade_idx', t);
  end loop;
end $$;
create or replace function public.definir_unidade()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  linha  jsonb := to_jsonb(new);
  dono   uuid;
begin
  if linha ? 'cliente_id' and linha->>'cliente_id' is not null then
    select unidade_id into dono from public.clientes where id = (linha->>'cliente_id')::uuid;
  end if;
  if dono is null and linha ? 'venda_id' and linha->>'venda_id' is not null then
    select unidade_id into dono from public.vendas where id = (linha->>'venda_id')::uuid;
  end if;
  if dono is null and linha ? 'agendamento_id' and linha->>'agendamento_id' is not null then
    select unidade_id into dono from public.agendamentos where id = (linha->>'agendamento_id')::uuid;
  end if;
  if dono is null then
    if tg_op = 'UPDATE' then
      dono := coalesce(new.unidade_id, old.unidade_id);
    else
      dono := coalesce(new.unidade_id, public.minha_unidade(),
                       (select id from public.unidades where tipo = 'casa'));
    end if;
  end if;
  new.unidade_id := dono;
  return new;
end $$;
create or replace function public.levar_dados_do_cliente()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  t text;
begin
  foreach t in array array['equipamentos', 'agendamentos', 'oportunidades', 'vendas',
                           'lancamentos', 'atividades', 'fotos'] loop
    execute format('update public.%I set unidade_id = $1 where cliente_id = $2 and unidade_id <> $1', t)
      using new.unidade_id, new.id;
  end loop;
  return null;
end $$;
create or replace function public.levar_itens_da_venda()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  update public.venda_itens set unidade_id = new.unidade_id
   where venda_id = new.id and unidade_id <> new.unidade_id;
  return null;
end $$;
revoke execute on function public.definir_unidade()        from public;
revoke execute on function public.levar_dados_do_cliente() from public;
revoke execute on function public.levar_itens_da_venda()   from public;
do $$
declare
  t text;
  tabelas text[] := array[
    'clientes', 'equipamentos', 'agendamentos', 'oportunidades',
    'vendas', 'venda_itens', 'lancamentos', 'atividades', 'fotos'
  ];
begin
  foreach t in array tabelas loop
    execute format('drop trigger if exists definir_unidade on public.%I', t);
    execute format(
      'create trigger definir_unidade before insert or update on public.%I
         for each row execute function public.definir_unidade()', t);
  end loop;
end $$;
drop trigger if exists levar_dados_do_cliente on public.clientes;
create trigger levar_dados_do_cliente
  after update of unidade_id on public.clientes
  for each row when (old.unidade_id is distinct from new.unidade_id)
  execute function public.levar_dados_do_cliente();
drop trigger if exists levar_itens_da_venda on public.vendas;
create trigger levar_itens_da_venda
  after update of unidade_id on public.vendas
  for each row when (old.unidade_id is distinct from new.unidade_id)
  execute function public.levar_itens_da_venda();
create or replace function pg_temp.trocar_politicas(tabela text, definicoes text[])
returns void language plpgsql as $$
declare
  p text;
  d text;
begin
  for p in select policyname from pg_policies
            where schemaname = 'public' and tablename = tabela loop
    execute format('drop policy %I on public.%I', p, tabela);
  end loop;
  foreach d in array definicoes loop
    execute replace(d, '@', format('public.%I', tabela));
  end loop;
end $$;
do $$
declare
  t text;
  regra constant text :=
    '((select public.eh_gestao()) or unidade_id = (select public.minha_unidade()))';
begin
  foreach t in array array['clientes', 'equipamentos', 'agendamentos', 'oportunidades',
                           'vendas', 'venda_itens', 'lancamentos', 'atividades', 'fotos'] loop
    perform pg_temp.trocar_politicas(t, array[
      format('create policy por_unidade on @ for all to authenticated using %s with check %s',
             regra, regra)
    ]);
  end loop;
  foreach t in array array['funcionarios', 'conversas', 'mensagens', 'whatsapp_estado'] loop
    if exists (select 1 from information_schema.tables
                where table_schema = 'public' and table_name = t) then
      perform pg_temp.trocar_politicas(t, array[
        'create policy so_gestao on @ for all to authenticated
           using ((select public.eh_gestao())) with check ((select public.eh_gestao()))'
      ]);
    end if;
  end loop;
  perform pg_temp.trocar_politicas('produtos', array[
    'create policy produtos_ler on @ for select to authenticated
       using ((select public.minha_unidade()) is not null)',
    'create policy produtos_gestao on @ for all to authenticated
       using ((select public.eh_gestao())) with check ((select public.eh_gestao()))'
  ]);
end $$;
create or replace function public.arquivo_permitido(caminho text, escrita boolean)
returns boolean
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  pasta   text := split_part(caminho, '/', 1);
  cliente text;
begin
  if public.eh_gestao() then return true; end if;
  if public.minha_unidade() is null then return false; end if;
  if pasta = 'produto' then return not escrita; end if;
  cliente := case when pasta = 'perfil'
                  then split_part(split_part(caminho, '/', 2), '.', 1)
                  else pasta end;
  return exists (select 1 from public.clientes
                  where id::text = cliente and unidade_id = public.minha_unidade());
end $$;
revoke execute on function public.arquivo_permitido(text, boolean) from public;
grant  execute on function public.arquivo_permitido(text, boolean) to authenticated;
do $$
declare
  p text;
begin
  for p in select unnest(array['fotos_ler', 'fotos_enviar', 'fotos_atualizar', 'fotos_remover',
                               'wa_midia_ler', 'wa_midia_enviar', 'wa_midia_atualizar', 'wa_midia_remover']) loop
    execute format('drop policy if exists %I on storage.objects', p);
  end loop;
end $$;
create policy fotos_ler on storage.objects for select to authenticated
  using (bucket_id = 'fotos-clientes' and public.arquivo_permitido(name, false));
create policy fotos_enviar on storage.objects for insert to authenticated
  with check (bucket_id = 'fotos-clientes' and public.arquivo_permitido(name, true));
create policy fotos_atualizar on storage.objects for update to authenticated
  using (bucket_id = 'fotos-clientes' and public.arquivo_permitido(name, true))
  with check (bucket_id = 'fotos-clientes' and public.arquivo_permitido(name, true));
create policy fotos_remover on storage.objects for delete to authenticated
  using (bucket_id = 'fotos-clientes' and public.arquivo_permitido(name, true));
create policy wa_midia_ler on storage.objects for select to authenticated
  using (bucket_id = 'whatsapp-midia' and (select public.eh_gestao()));
create policy wa_midia_enviar on storage.objects for insert to authenticated
  with check (bucket_id = 'whatsapp-midia' and (select public.eh_gestao()));
create policy wa_midia_atualizar on storage.objects for update to authenticated
  using (bucket_id = 'whatsapp-midia' and (select public.eh_gestao()))
  with check (bucket_id = 'whatsapp-midia' and (select public.eh_gestao()));
create policy wa_midia_remover on storage.objects for delete to authenticated
  using (bucket_id = 'whatsapp-midia' and (select public.eh_gestao()));

-- ---- 032_usuario_no_perfil ----
alter table public.perfis add column if not exists usuario text;
create or replace function public.usuario_do_email(email text)
returns text
language sql
immutable
as $$
  select case when lower(email) like '%@waterfall.app'
              then split_part(lower(email), '@', 1)
              else lower(email) end
$$;
update public.perfis p
   set usuario = public.usuario_do_email(u.email)
  from auth.users u
 where u.id = p.user_id and p.usuario is null;
create or replace function public.criar_perfil_do_usuario()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  insert into public.perfis (user_id, nome, usuario)
  values (new.id,
          coalesce(nullif(new.raw_user_meta_data->>'nome', ''),
                   nullif(new.raw_user_meta_data->>'display_name', ''),
                   split_part(new.email, '@', 1)),
          public.usuario_do_email(new.email))
  on conflict (user_id) do nothing;
  return new;
end $$;
revoke execute on function public.criar_perfil_do_usuario() from public;

-- ---- 033_fotos_sem_regras_antigas ----
do $$
begin
  if (select count(*) from pg_policies
       where schemaname = 'storage' and tablename = 'objects'
         and policyname in ('fotos_ler', 'fotos_enviar', 'fotos_atualizar', 'fotos_remover')) <> 4 then
    raise exception
      'ABORTADO: faltam as politicas fotos_* em storage.objects. Rode sql/031_dados_por_unidade.sql primeiro.';
  end if;
end $$;
do $$
declare p text;
begin
  for p in select policyname from pg_policies
            where schemaname = 'storage' and tablename = 'objects'
              and policyname not in ('fotos_ler', 'fotos_enviar', 'fotos_atualizar', 'fotos_remover')
              and coalesce(qual, '') || coalesce(with_check, '') like '%fotos-clientes%'
  loop
    execute format('drop policy %I on storage.objects', p);
    raise notice 'Removida a politica "%" de storage.objects', p;
  end loop;
end $$;

-- ---- 034_whatsapp_por_usuario ----
do $$
begin
  if not exists (select 1 from information_schema.tables
                  where table_schema = 'public' and table_name = 'whatsapp_estado') then
    raise exception 'ABORTADO: falta a tabela whatsapp_estado. Rode sql/029_whatsapp_confiavel.sql primeiro.';
  end if;
  if not exists (select 1 from pg_proc where proname = 'eh_gestao') then
    raise exception 'ABORTADO: falta a função eh_gestao(). Rode sql/030 e sql/031 primeiro.';
  end if;
end $$;
alter table public.whatsapp_estado
  add column if not exists dono_id    uuid references auth.users(id) on delete set null,
  add column if not exists unidade_id uuid references public.unidades(id) on delete set null,
  add column if not exists numero     text,      -- E.164 do celular pareado
  add column if not exists criado_em  timestamptz not null default now();
comment on column public.whatsapp_estado.dono_id is
  'Usuário dono do número. Vazio = número da empresa (usado pela gestão).';
create unique index if not exists whatsapp_estado_um_por_dono
  on public.whatsapp_estado (dono_id) where dono_id is not null;
update public.whatsapp_estado
   set unidade_id = (select id from public.unidades where tipo = 'casa')
 where unidade_id is null and dono_id is null;
create table if not exists public.whatsapp_tokens (
  instancia  text primary key references public.whatsapp_estado(instancia)
             on update cascade on delete cascade,
  token      text not null,
  criado_em  timestamptz not null default now()
);
alter table public.whatsapp_tokens enable row level security;
revoke all on public.whatsapp_tokens from anon, authenticated;
update public.conversas
   set instancia = (select instancia from public.whatsapp_estado
                     where dono_id is null order by atualizado_em desc limit 1)
 where instancia is distinct from (select instancia from public.whatsapp_estado
                                    where dono_id is null order by atualizado_em desc limit 1)
   and exists (select 1 from public.whatsapp_estado where dono_id is null);
alter table public.conversas alter column instancia drop default;
do $$
declare c text;
begin
  for c in select con.conname
             from pg_constraint con
             join pg_class t on t.oid = con.conrelid
            where t.relname = 'conversas' and con.contype = 'u'
              and (select array_agg(a.attname::text) from pg_attribute a
                    where a.attrelid = t.oid and a.attnum = any(con.conkey)) = array['numero'] loop
    execute format('alter table public.conversas drop constraint %I', c);
  end loop;
end $$;
create unique index if not exists conversas_instancia_numero
  on public.conversas (instancia, numero);
create index if not exists conversas_numero_idx on public.conversas (numero);
do $$
declare c text;
begin
  for c in select con.conname
             from pg_constraint con
             join pg_class t on t.oid = con.conrelid
            where t.relname = 'mensagens' and con.contype = 'u'
              and (select array_agg(a.attname::text) from pg_attribute a
                    where a.attrelid = t.oid and a.attnum = any(con.conkey)) = array['wa_message_id'] loop
    execute format('alter table public.mensagens drop constraint %I', c);
  end loop;
end $$;
create unique index if not exists mensagens_conversa_wa_id
  on public.mensagens (conversa_id, wa_message_id);
create index if not exists mensagens_wa_id_idx on public.mensagens (wa_message_id);
create or replace function public.pode_usar_instancia(alvo text)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select public.eh_gestao()
      or exists (select 1 from public.whatsapp_estado e
                  join public.perfis p on p.user_id = e.dono_id
                 where e.instancia = alvo and e.dono_id = auth.uid()
                   and p.ativo and p.papel is not null)
$$;
create or replace function public.pode_ver_conversa(conversa uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (select 1 from public.conversas c
                  where c.id = conversa and public.pode_usar_instancia(c.instancia))
$$;
revoke all on function public.pode_usar_instancia(text) from public, anon;
revoke all on function public.pode_ver_conversa(uuid) from public, anon;
grant execute on function public.pode_usar_instancia(text) to authenticated;
grant execute on function public.pode_ver_conversa(uuid) to authenticated;
do $$
declare r record;
begin
  for r in select policyname, tablename from pg_policies
            where schemaname = 'public' and tablename in ('conversas', 'mensagens', 'whatsapp_estado') loop
    execute format('drop policy %I on public.%I', r.policyname, r.tablename);
  end loop;
end $$;
create policy por_numero on public.conversas for all to authenticated
  using (public.pode_usar_instancia(instancia))
  with check (public.pode_usar_instancia(instancia));
create policy por_numero on public.mensagens for all to authenticated
  using (public.pode_ver_conversa(conversa_id))
  with check (public.pode_ver_conversa(conversa_id));
create policy por_numero_ler on public.whatsapp_estado for select to authenticated
  using (public.pode_usar_instancia(instancia));
create policy gestao_escreve on public.whatsapp_estado for all to authenticated
  using ((select public.eh_gestao())) with check ((select public.eh_gestao()));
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
    else public.eh_gestao()
  end
$$;
revoke all on function public.midia_whatsapp_permitida(text) from public, anon;
grant execute on function public.midia_whatsapp_permitida(text) to authenticated;
drop policy if exists wa_midia_ler on storage.objects;
create policy wa_midia_ler on storage.objects for select to authenticated
  using (bucket_id = 'whatsapp-midia' and public.midia_whatsapp_permitida(name));

-- ---- 035_varios_funis ----
create table if not exists public.funis (
  id         uuid primary key default gen_random_uuid(),
  nome       text not null check (length(btrim(nome)) > 0),
  cor        text not null default 'azul'
             check (cor in ('azul', 'verde', 'laranja', 'rosa', 'roxo', 'indigo',
                            'ciano', 'menta', 'amarelo', 'vermelho', 'cinza')),
  principal  boolean not null default false,
  ordem      numeric(20,10) not null default 1000,
  criado_em  timestamptz not null default now()
);
create unique index if not exists funis_um_principal on public.funis ((true)) where principal;
create table if not exists public.funil_etapas (
  id         uuid primary key default gen_random_uuid(),
  funil_id   uuid not null references public.funis(id) on delete cascade,
  chave      text not null default ('e' || substr(replace(gen_random_uuid()::text, '-', ''), 1, 10)),
  nome       text not null check (length(btrim(nome)) > 0),
  tipo       text not null default 'aberta' check (tipo in ('aberta', 'ganho', 'perdido')),
  ordem      integer not null default 0,
  criado_em  timestamptz not null default now(),
  unique (funil_id, chave),
  constraint funil_etapas_chave_do_tipo check (
    (tipo = 'aberta' and chave not in ('ganho', 'perdido')) or (tipo <> 'aberta' and chave = tipo)
  )
);
create index if not exists funil_etapas_funil_idx on public.funil_etapas (funil_id, ordem);
create or replace function public.guardar_regras_das_etapas()
returns trigger
language plpgsql
as $$
declare
  abertas integer;
begin
  if tg_op = 'INSERT' then
    if new.tipo = 'aberta' then
      select count(*) into abertas from public.funil_etapas
       where funil_id = new.funil_id and tipo = 'aberta';
      if abertas >= 15 then
        raise exception 'Um funil pode ter no máximo 15 etapas abertas.';
      end if;
    end if;
    return new;
  end if;
  if tg_op = 'UPDATE' then
    if new.tipo is distinct from old.tipo or new.chave is distinct from old.chave
       or new.funil_id is distinct from old.funil_id then
      raise exception 'O tipo, a chave e o funil de uma etapa não mudam — só o nome e a ordem.';
    end if;
    return new;
  end if;
  if not exists (select 1 from public.funis where id = old.funil_id) then
    return old;
  end if;
  if old.tipo <> 'aberta' then
    raise exception 'As etapas Ganho e Perdido não podem ser removidas: é por elas que o sistema sabe que um negócio foi fechado.';
  end if;
  select count(*) into abertas from public.funil_etapas
   where funil_id = old.funil_id and tipo = 'aberta' and id <> old.id;
  if abertas = 0 then
    raise exception 'Todo funil precisa de pelo menos uma etapa aberta.';
  end if;
  return old;
end $$;
drop trigger if exists funil_etapas_regras on public.funil_etapas;
create trigger funil_etapas_regras
  before insert or update or delete on public.funil_etapas
  for each row execute function public.guardar_regras_das_etapas();
create or replace function public.guardar_ultimo_funil()
returns trigger
language plpgsql
as $$
begin
  if (select count(*) from public.funis) <= 1 then
    raise exception 'O último funil não pode ser removido.';
  end if;
  return old;
end $$;
drop trigger if exists funis_ultimo on public.funis;
create trigger funis_ultimo
  before delete on public.funis
  for each row execute function public.guardar_ultimo_funil();
do $$
declare
  vendas uuid;
begin
  if not exists (select 1 from public.funis) then
    insert into public.funis (nome, cor, principal, ordem)
    values ('Vendas', 'azul', true, 1000)
    returning id into vendas;
    insert into public.funil_etapas (funil_id, chave, nome, tipo, ordem) values
      (vendas, 'contato',      'Em contato',     'aberta',  1),
      (vendas, 'agendado',     'Agendado',       'aberta',  2),
      (vendas, 'sem_resposta', 'Sem resposta',   'aberta',  3),
      (vendas, 'adiado',       'Adiado',         'aberta',  4),
      (vendas, 'proposta',     'Em proposta',    'aberta',  5),
      (vendas, 'negociacao',   'Em negociação',  'aberta',  6),
      (vendas, 'ganho',        'Venda fechada',  'ganho',   1000),
      (vendas, 'perdido',      'Venda perdida',  'perdido', 1001);
  end if;
end $$;
create or replace function public.funil_principal()
returns uuid
language sql
stable
security definer
set search_path = public
as $$
  select id from public.funis order by principal desc, ordem, criado_em limit 1
$$;
create or replace function public.primeira_etapa_aberta(funil uuid)
returns text
language sql
stable
security definer
set search_path = public
as $$
  select chave from public.funil_etapas
   where funil_id = funil and tipo = 'aberta'
   order by ordem, criado_em limit 1
$$;
alter table public.oportunidades
  add column if not exists funil_id uuid references public.funis(id) on delete restrict;
do $$
declare
  regra text;
begin
  for regra in
    select conname from pg_constraint
     where conrelid = 'public.oportunidades'::regclass
       and contype = 'c'
       and pg_get_constraintdef(oid) ilike '%etapa%'
  loop
    execute format('alter table public.oportunidades drop constraint %I', regra);
  end loop;
end $$;
alter table public.oportunidades alter column etapa drop default;
update public.oportunidades
   set funil_id = public.funil_principal()
 where funil_id is null;
update public.oportunidades o
   set etapa = public.primeira_etapa_aberta(o.funil_id)
 where not exists (select 1 from public.funil_etapas e
                    where e.funil_id = o.funil_id and e.chave = o.etapa);
do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'oportunidades_etapa_do_funil_fkey') then
    alter table public.oportunidades
      add constraint oportunidades_etapa_do_funil_fkey
      foreign key (funil_id, etapa) references public.funil_etapas (funil_id, chave);
  end if;
end $$;
create index if not exists oportunidades_funil_idx on public.oportunidades (funil_id, etapa, ordem);
create or replace function public.encaixar_no_funil()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  sem_funil boolean := new.funil_id is null;
begin
  if tg_op = 'UPDATE' then
    new.funil_id := coalesce(new.funil_id, old.funil_id);
    new.etapa    := coalesce(new.etapa, old.etapa);
    sem_funil := false;
  end if;
  if new.funil_id is null then
    new.funil_id := public.funil_principal();
  end if;
  if sem_funil or new.etapa is null or not exists (
       select 1 from public.funil_etapas where funil_id = new.funil_id and chave = new.etapa) then
    new.etapa := public.primeira_etapa_aberta(new.funil_id);
    if tg_op = 'INSERT' then
      new.ordem := coalesce((select max(ordem) from public.oportunidades
                              where funil_id = new.funil_id and etapa = new.etapa), 0) + 1000;
    end if;
  end if;
  return new;
end $$;
drop trigger if exists oportunidades_encaixar_no_funil on public.oportunidades;
create trigger oportunidades_encaixar_no_funil
  before insert or update on public.oportunidades
  for each row execute function public.encaixar_no_funil();
create table if not exists public.oportunidade_historico (
  id               uuid primary key default gen_random_uuid(),
  oportunidade_id  uuid not null references public.oportunidades(id) on delete cascade,
  de_funil         text,
  de_etapa         text,
  para_funil       text,
  para_etapa       text,
  para_funil_id    uuid,
  para_etapa_chave text,
  motivo           text,         -- "etapa removida", "funil removido"…
  feito_por        text,
  feito_em         timestamptz not null default now()
);
create index if not exists oportunidade_historico_idx
  on public.oportunidade_historico (oportunidade_id, feito_em);
create or replace function public.registrar_mudanca_de_etapa()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  quem text;
begin
  if tg_op = 'UPDATE' and new.funil_id is not distinct from old.funil_id
                      and new.etapa is not distinct from old.etapa then
    return null;
  end if;
  quem := coalesce(
    (select coalesce(usuario, nome) from public.perfis where user_id = auth.uid()),
    nullif(new.criado_por, ''),
    'sistema');
  insert into public.oportunidade_historico
    (oportunidade_id, de_funil, de_etapa, para_funil, para_etapa,
     para_funil_id, para_etapa_chave, motivo, feito_por)
  values (
    new.id,
    case when tg_op = 'UPDATE' then (select nome from public.funis where id = old.funil_id) end,
    case when tg_op = 'UPDATE' then (select nome from public.funil_etapas
                                      where funil_id = old.funil_id and chave = old.etapa) end,
    (select nome from public.funis where id = new.funil_id),
    (select nome from public.funil_etapas where funil_id = new.funil_id and chave = new.etapa),
    new.funil_id,
    new.etapa,
    coalesce(nullif(current_setting('waterfall.motivo', true), ''),
             case when tg_op = 'INSERT' then 'negócio criado' end),
    quem
  );
  return null;
end $$;
drop trigger if exists oportunidades_historico on public.oportunidades;
create trigger oportunidades_historico
  after insert or update of funil_id, etapa on public.oportunidades
  for each row execute function public.registrar_mudanca_de_etapa();
create or replace function public.criar_funil(p_nome text, p_cor text default null)
returns public.funis
language plpgsql
security invoker
set search_path = public
as $$
declare
  paleta constant text[] := array['azul', 'verde', 'laranja', 'rosa', 'roxo', 'indigo',
                                  'ciano', 'menta', 'amarelo', 'vermelho', 'cinza'];
  cor  text := p_cor;
  novo public.funis;
begin
  if length(btrim(coalesce(p_nome, ''))) = 0 then
    raise exception 'Dê um nome ao funil.';
  end if;
  if cor is null then
    select c into cor
      from unnest(paleta) with ordinality as p(c, posicao)
     order by (select count(*) from public.funis f where f.cor = p.c), posicao
     limit 1;
  end if;
  insert into public.funis (nome, cor, ordem)
  values (btrim(p_nome), cor,
          coalesce((select max(ordem) from public.funis), 0) + 1000)
  returning * into novo;
  insert into public.funil_etapas (funil_id, chave, nome, tipo, ordem) values
    (novo.id, 'novo',      'Novo',         'aberta',  1),
    (novo.id, 'andamento', 'Em andamento', 'aberta',  2),
    (novo.id, 'ganho',     'Ganho',        'ganho',   1000),
    (novo.id, 'perdido',   'Perdido',      'perdido', 1001);
  return novo;
end $$;
create or replace function public.remover_etapa(p_etapa uuid, p_destino uuid default null)
returns void
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_etapa   public.funil_etapas;
  v_destino public.funil_etapas;
  base      numeric;
begin
  select * into v_etapa from public.funil_etapas where id = p_etapa;
  if not found then
    raise exception 'Etapa não encontrada.';
  end if;
  if exists (select 1 from public.oportunidades where funil_id = v_etapa.funil_id and etapa = v_etapa.chave) then
    select * into v_destino from public.funil_etapas where id = p_destino;
    if not found or v_destino.funil_id <> v_etapa.funil_id or v_destino.id = v_etapa.id or v_destino.tipo <> 'aberta' then
      raise exception 'Escolha para qual outra etapa aberta deste funil vão os negócios.';
    end if;
    perform set_config('waterfall.motivo', 'etapa removida', true);
    base := coalesce((select max(ordem) from public.oportunidades
                       where funil_id = v_destino.funil_id and etapa = v_destino.chave), 0);
    update public.oportunidades o
       set etapa = v_destino.chave,
           ordem = base + n.posicao * 1000
      from (select id, row_number() over (order by ordem, criado_em) as posicao
              from public.oportunidades
             where funil_id = v_etapa.funil_id and etapa = v_etapa.chave) n
     where o.id = n.id;
    perform set_config('waterfall.motivo', '', true);
  end if;
  delete from public.funil_etapas where id = p_etapa;
end $$;
create or replace function public.remover_funil(p_funil uuid, p_destino uuid default null, p_apagar boolean default false)
returns void
language plpgsql
security invoker
set search_path = public
as $$
declare
  primeira text;
  base     numeric;
begin
  if not exists (select 1 from public.funis where id = p_funil) then
    raise exception 'Funil não encontrado.';
  end if;
  if (select count(*) from public.funis) <= 1 then
    raise exception 'O último funil não pode ser removido.';
  end if;
  if exists (select 1 from public.oportunidades where funil_id = p_funil) then
    if p_apagar then
      delete from public.oportunidades where funil_id = p_funil;
    else
      if p_destino is null or p_destino = p_funil
         or not exists (select 1 from public.funis where id = p_destino) then
        raise exception 'Escolha para qual funil vão os negócios, ou marque para apagá-los junto.';
      end if;
      primeira := public.primeira_etapa_aberta(p_destino);
      base := coalesce((select max(ordem) from public.oportunidades where funil_id = p_destino), 0);
      perform set_config('waterfall.motivo', 'funil removido', true);
      update public.oportunidades o
         set funil_id = p_destino,
             etapa = case when o.etapa in ('ganho', 'perdido') then o.etapa else primeira end,
             ordem = base + n.posicao * 1000
        from (select id, row_number() over (order by etapa, ordem, criado_em) as posicao
                from public.oportunidades where funil_id = p_funil) n
       where o.id = n.id;
      perform set_config('waterfall.motivo', '', true);
    end if;
  end if;
  delete from public.funis where id = p_funil;
end $$;
create or replace function public.definir_funil_principal(p_funil uuid)
returns void
language plpgsql
security invoker
set search_path = public
as $$
begin
  update public.funis set principal = false where principal and id <> p_funil;
  update public.funis set principal = true where id = p_funil;
end $$;
alter table public.funis enable row level security;
alter table public.funil_etapas enable row level security;
alter table public.oportunidade_historico enable row level security;
do $$
declare
  t text;
begin
  foreach t in array array['funis', 'funil_etapas'] loop
    if not exists (select 1 from pg_policies where schemaname = 'public' and tablename = t and policyname = 'ler') then
      execute format('create policy ler on public.%I for select to authenticated using (true)', t);
    end if;
    if not exists (select 1 from pg_policies where schemaname = 'public' and tablename = t and policyname = 'gestao_escreve') then
      execute format(
        'create policy gestao_escreve on public.%I for all to authenticated
           using ((select public.eh_gestao())) with check ((select public.eh_gestao()))', t);
    end if;
  end loop;
  if not exists (select 1 from pg_policies where schemaname = 'public'
                  and tablename = 'oportunidade_historico' and policyname = 'segue_o_negocio') then
    create policy segue_o_negocio on public.oportunidade_historico
      for select to authenticated
      using (exists (select 1 from public.oportunidades o
                     where o.id = oportunidade_historico.oportunidade_id));
  end if;
end $$;
revoke execute on function public.criar_funil(text, text) from public, anon;
revoke execute on function public.remover_etapa(uuid, uuid) from public, anon;
revoke execute on function public.remover_funil(uuid, uuid, boolean) from public, anon;
revoke execute on function public.definir_funil_principal(uuid) from public, anon;
grant execute on function public.criar_funil(text, text) to authenticated;
grant execute on function public.remover_etapa(uuid, uuid) to authenticated;
grant execute on function public.remover_funil(uuid, uuid, boolean) to authenticated;
grant execute on function public.definir_funil_principal(uuid) to authenticated;
do $$
declare
  t text;
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    foreach t in array array['oportunidades', 'funis', 'funil_etapas'] loop
      if not exists (select 1 from pg_publication_tables
                      where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = t) then
        execute format('alter publication supabase_realtime add table public.%I', t);
      end if;
    end loop;
  end if;
end $$;

-- ---- 036_mensagens_agendadas ----
do $$
begin
  if not exists (select 1 from pg_proc where proname = 'pode_ver_conversa') then
    raise exception 'ABORTADO: falta a função pode_ver_conversa(). Rode sql/034_whatsapp_por_usuario.sql primeiro.';
  end if;
end $$;
create table if not exists public.mensagens_agendadas (
  id            uuid primary key default gen_random_uuid(),
  conversa_id   uuid not null references public.conversas(id) on delete cascade,
  texto         text not null check (length(btrim(texto)) > 0 and length(texto) <= 4096),
  enviar_em     timestamptz not null,
  status        text not null default 'pendente'
                check (status in ('pendente', 'enviando', 'enviada', 'cancelada', 'erro')),
  erro          text,
  criado_por    uuid references auth.users(id) on delete set null,
  mensagem_id   uuid references public.mensagens(id) on delete set null,
  criado_em     timestamptz not null default now(),
  atualizado_em timestamptz not null default now()
);
create index if not exists mensagens_agendadas_fila_idx
  on public.mensagens_agendadas (status, enviar_em);
create index if not exists mensagens_agendadas_conversa_idx
  on public.mensagens_agendadas (conversa_id);
drop trigger if exists mensagens_agendadas_atualizado_em on public.mensagens_agendadas;
create trigger mensagens_agendadas_atualizado_em
  before update on public.mensagens_agendadas
  for each row execute function public.tocar_atualizado_em();
alter table public.mensagens_agendadas enable row level security;
drop policy if exists por_conversa_ler on public.mensagens_agendadas;
create policy por_conversa_ler on public.mensagens_agendadas
  for select to authenticated
  using (public.pode_ver_conversa(conversa_id));
revoke insert, update, delete on public.mensagens_agendadas from anon, authenticated;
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
create table if not exists public.relogio (
  id           integer primary key default 1 check (id = 1),
  rodando_ate  timestamptz,
  ultima_volta timestamptz
);
insert into public.relogio (id) values (1) on conflict (id) do nothing;
alter table public.relogio enable row level security;
revoke all on public.relogio from anon, authenticated;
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

-- ---- 038_campanhas ----
do $$
begin
  if not exists (select 1 from pg_proc where proname = 'pegar_relogio') then
    raise exception 'ABORTADO: falta o relógio. Rode sql/036_mensagens_agendadas.sql primeiro.';
  end if;
  if not exists (select 1 from pg_proc where proname = 'pode_usar_instancia') then
    raise exception 'ABORTADO: falta pode_usar_instancia(). Rode sql/034_whatsapp_por_usuario.sql primeiro.';
  end if;
end $$;
create table if not exists public.campanhas (
  id                   uuid primary key default gen_random_uuid(),
  nome                 text not null check (length(btrim(nome)) > 0 and length(nome) <= 120),
  instancia            text not null,
  status               text not null default 'rascunho'
                       check (status in ('rascunho', 'enviando', 'pausada', 'concluida', 'cancelada')),
  variacoes            jsonb not null default '[]'::jsonb
                       check (jsonb_typeof(variacoes) = 'array' and jsonb_array_length(variacoes) <= 3),
  midia_path           text,
  midia_nome           text,
  intervalo_min        integer not null default 30 check (intervalo_min between 30 and 3600),
  intervalo_max        integer not null default 90 check (intervalo_max between 30 and 3600),
  limite_diario        integer not null default 80 check (limite_diario between 1 and 1000),
  so_horario_comercial boolean not null default true,
  rodape_saida         boolean not null default true,
  publico              jsonb not null default '{}'::jsonb,
  consentimento_em     timestamptz,
  proximo_envio_em     timestamptz,
  motivo_pausa         text,
  criado_por           uuid references auth.users(id) on delete set null,
  iniciada_em          timestamptz,
  concluida_em         timestamptz,
  criado_em            timestamptz not null default now(),
  atualizado_em        timestamptz not null default now(),
  constraint campanhas_intervalo_ordem check (intervalo_max >= intervalo_min)
);
create index if not exists campanhas_fila_idx on public.campanhas (status, proximo_envio_em);
create index if not exists campanhas_instancia_idx on public.campanhas (instancia);
drop trigger if exists campanhas_atualizado_em on public.campanhas;
create trigger campanhas_atualizado_em
  before update on public.campanhas
  for each row execute function public.tocar_atualizado_em();
create table if not exists public.campanha_destinatarios (
  id            uuid primary key default gen_random_uuid(),
  campanha_id   uuid not null references public.campanhas(id) on delete cascade,
  numero        text not null,
  nome          text,
  conversa_id   uuid references public.conversas(id) on delete set null,
  cliente_id    uuid references public.clientes(id) on delete set null,
  origem        text not null default 'conversa' check (origem in ('conversa', 'importado')),
  status        text not null default 'pendente'
                check (status in ('pendente', 'enviando', 'enviada', 'erro', 'ignorado')),
  erro          text,
  mensagem_id   uuid references public.mensagens(id) on delete set null,
  enviado_em    timestamptz,
  respondido_em timestamptz,
  criado_em     timestamptz not null default now(),
  atualizado_em timestamptz not null default now(),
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
create table if not exists public.whatsapp_descadastros (
  numero            text primary key,            -- E.164, como em conversas
  descadastrado_em  timestamptz not null default now(),
  instancia         text,                        -- por qual número pediu
  campanha_id       uuid references public.campanhas(id) on delete set null
);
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
drop policy if exists logados_ler on public.whatsapp_descadastros;
create policy logados_ler on public.whatsapp_descadastros
  for select to authenticated
  using (true);
revoke insert, update, delete on public.campanhas from anon, authenticated;
revoke insert, update, delete on public.campanha_destinatarios from anon, authenticated;
revoke insert, update, delete on public.whatsapp_descadastros from anon, authenticated;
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

commit;

notify pgrst, 'reload schema';

-- O resultado que deve aparecer: a empresa, 1 ou mais gestores, 0 clientes.
select (select nome from public.unidades where tipo = 'casa')          as empresa,
       (select count(*) from public.perfis where papel = 'gestao')     as gestores,
       (select count(*) from public.funil_etapas)                      as etapas_do_funil,
       (select count(*) from public.clientes)                          as clientes,
       (select count(*) from public.produtos)                          as produtos;
