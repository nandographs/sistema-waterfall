-- As tabelas que nasceram no painel do Supabase, antes da migração 001, e por
-- isso não estão em sql/. Só as colunas originais: o resto vem das migrações.
--
-- Ficou de fora, de propósito, a `vendas_legado`: é o histórico do modelo
-- antigo de vendas e o aplicativo não a lê. `agendamentos.venda_id` apontava
-- para ela; continua existindo, sem o vínculo.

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
