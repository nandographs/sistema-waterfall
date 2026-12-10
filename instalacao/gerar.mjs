// Monta os arquivos que criam o banco VAZIO numa conta nova do Supabase, a
// partir de base.sql + as migrações de sql/, na ordem:
//
//   instalar.sql          toda a estrutura, numa transação só
//   ligar-agendadas.sql   o despertador das mensagens agendadas (migração 037)
//
//   node instalacao/gerar.mjs
//
// Não acessa banco nenhum: só lê e escreve arquivos.

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const AQUI = path.dirname(fileURLToPath(import.meta.url))
const SQL = path.join(AQUI, '..', 'sql')

// 013 cria cartões para conversas antigas e 018 importa CLIENTES REAIS: são
// dados, não estrutura. A 037 sai em arquivo próprio: depende da função publicada.
const FORA = ['013', '018', '037']

const ler = (arquivo) => fs.readFileSync(arquivo, 'utf8').replace(/\r\n/g, '\n')
const semComentarios = (sql) => sql.split('\n')
  .filter((l) => l.trim() && !l.trim().startsWith('--')).join('\n')

// Troca que precisa acontecer exatamente uma vez: se a migração mudar e o
// trecho sumir, melhor parar aqui do que gerar um instalador errado.
function trocar(texto, de, para) {
  const vezes = texto.split(de).length - 1
  if (vezes !== 1) throw new Error(`esperava 1 ocorrência de "${de}", achei ${vezes}`)
  return texto.replace(de, () => para)
}

const migracoes = fs.readdirSync(SQL)
  .filter((f) => /^\d{3}_.*\.sql$/.test(f) && !FORA.includes(f.slice(0, 3))).sort()

const corpo = migracoes.map((f) => {
  // Cada migração tem a sua transação; aqui vale a do instalador inteiro.
  let sql = semComentarios(ler(path.join(SQL, f)))
    .split('\n').filter((l) => !/^(begin|commit);$|^notify pgrst/i.test(l.trim())).join('\n')
  if (f.startsWith('030')) {
    sql = trocar(sql, "select 'Waterfall', 'casa'", "select current_setting('instalacao.empresa'), 'casa'")
  }
  return `-- ---- ${f.replace('.sql', '')} ----\n${sql}`
}).join('\n\n')

const instalar = `-- ============================================================================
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
${semComentarios(ler(path.join(AQUI, 'base.sql')))}

${corpo}

commit;

notify pgrst, 'reload schema';

-- O resultado que deve aparecer: a empresa, 1 ou mais gestores, 0 clientes.
select (select nome from public.unidades where tipo = 'casa')          as empresa,
       (select count(*) from public.perfis where papel = 'gestao')     as gestores,
       (select count(*) from public.funil_etapas)                      as etapas_do_funil,
       (select count(*) from public.clientes)                          as clientes,
       (select count(*) from public.produtos)                          as produtos;
`
fs.writeFileSync(path.join(AQUI, 'instalar.sql'), instalar)

// ---- o despertador ---------------------------------------------------------
let relogio = semComentarios(ler(path.join(SQL, '037_relogio_pg_cron.sql')))
const url = relogio.match(/https:\/\/[a-z0-9]+\.supabase\.co/g) ?? []
if (url.length !== 1) throw new Error(`esperava 1 endereço do Supabase na 037, achei ${url.length}`)
relogio = trocar(relogio, url[0], 'https://ID_DO_PROJETO.supabase.co')
// O id entra por uma linha só, no topo, conferida antes de qualquer mudança.
relogio = trocar(relogio, "  $cmd$\n    select net.http_post(", "  replace($cmd$\n    select net.http_post(")
relogio = trocar(relogio, '  $cmd$\n);', "  $cmd$, 'ID_DO_PROJETO', current_setting('instalacao.projeto'))\n);")
relogio = trocar(relogio, "\nnotify pgrst, 'reload schema';", '')

fs.writeFileSync(path.join(AQUI, 'ligar-agendadas.sql'), `-- ============================================================================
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

${relogio}

commit;

notify pgrst, 'reload schema';

select jobname, schedule, active from cron.job where jobname = 'wa-relogio';
`)

console.log(`instalar.sql: base + ${migracoes.length} migrações (fora: ${FORA.join(', ')})`)
