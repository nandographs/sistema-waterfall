# Sistema Waterfall — Visão geral para outra IA

Documento de contexto. Descreve **o que o sistema é, como está organizado e quais
regras de negócio existem**, para que outro agente consiga trabalhar no código
sem precisar reler tudo.

---

## 1. O que é

Aplicação web (SPA) de gestão para uma empresa de **purificadores/filtros de água**
(marca Waterfall). Um operador único (ou poucos usuários internos) usa o sistema
para tocar o negócio inteiro:

- cadastro de **clientes** e do **equipamento instalado** na casa de cada um;
- **catálogo de produtos** (aparelhos e refis, com vínculo entre eles);
- **agenda** de visitas/instalações/trocas e um **diário de trabalho** (ligações, WhatsApps, tarefas);
- **funil de negociações** (CRM em quadro Kanban), da primeira conversa até a venda ou a perda;
- **vendas/orçamentos** com itens, descontos, frete e parcelamento;
- **financeiro** (contas a receber/pagar, baixa, estorno, fechamento mensal);
- geração dos documentos oficiais em **.docx e .pdf**: *Ordem de Serviço* e *Pedido de Venda*;
- **ciclo de troca de refil**: ao concluir uma instalação, o equipamento é criado
  e a próxima troca já é prevista pela periodicidade do refil.

Todo o código, comentários, nomes de variáveis e interface estão em **português do
Brasil**. Mantenha esse padrão ao escrever código novo.

---

## 2. Stack e execução

| Item | Escolha |
|---|---|
| Front-end | React 18 + React Router 6 (SPA, sem SSR) |
| Build | Vite 5 |
| Estilo | Tailwind CSS 4 (via `@tailwindcss/vite`), utilitários inline nas telas |
| Backend | **Supabase** (Postgres + Auth + Storage) — não existe servidor próprio |
| Documentos | JSZip (edita o `word/document.xml` de um `.docx` modelo), jsPDF + html2canvas |
| Imagens | `browser-image-compression` no cliente |
| Deploy | Vercel (`vercel.json`) |

Comandos:

```bash
npm run dev
```

- `npm run dev` — Vite na porta 5173 (ou `PORT`)
- `npm run build` — build de produção
- `npm test` — roda `scripts/testar-*.mjs`, testes em Node puro, sem framework

Variáveis de ambiente (`.env`): `VITE_SUPABASE_URL`, `VITE_SUPABASE_ANON_KEY`.

---

## 3. Arquitetura

```
src/
  main.jsx / App.jsx      sessão, carregamento inicial, rotas, layout
  pages/                  uma tela por rota
  components/             UI compartilhada, modais, navegação
  data/
    repository.js         CAMADA DE DADOS (o coração do sistema, ~1250 linhas)
    financeiro.js         regras de dinheiro puras (testáveis em Node)
    fotos.js
  lib/
    supabaseClient.js, auth.js, datas.js, mascaras.js, cep.js, imagem.js
  os/                     Ordem de Serviço: fill.js, gerar.js, gerarPdf.js, reference.docx
  pedido/                 Pedido de Venda: mesma estrutura
  documentos/docx.js      plumbing compartilhado dos dois documentos
sql/                      migrações numeradas 001..008, rodadas à mão no SQL Editor
scripts/                  testes em Node
```

### Padrão central: cache em memória + escrita assíncrona

`src/data/repository.js` é a única porta para os dados. O modelo é:

- `carregarDados()` roda **uma vez logo após o login** e traz todas as tabelas
  para um `cache` em memória;
- as telas leem de forma **síncrona**: `clientes.list()`, `produtos.get(id)`;
- `create/update/remove` são **assíncronos** (rede) e atualizam o cache ao concluir;
- as telas re-renderizam guardando o resultado de `list()` em `useState` e
  chamando um `refresh()` depois de salvar.

Conversões automáticas nas fronteiras:

- app→banco: `camelCase` → `snake_case`; string vazia → `null`; `id`/`criadoEm` nunca são enviados;
- banco→app: `snake_case` → `camelCase`; `null` → `''` (para inputs controlados).

Exceção de volume: **atividades** não são carregadas inteiras — traz-se a janela
dos últimos 365 dias **mais** tudo que estiver `pendente`, de qualquer data.

### Sessão (App.jsx)

Detalhe importante e não óbvio: o Supabase dispara `TOKEN_REFRESHED`/`SIGNED_IN`
sempre que a aba volta ao foco. O `App.jsx` ignora esses eventos de propósito —
trocar o objeto da sessão remontava a árvore inteira e recarregava o banco. O
efeito de carga depende do **id do usuário**, não do objeto de sessão.

---

## 4. Modelo de dados (Postgres/Supabase)

Tabelas: `clientes`, `produtos`, `equipamentos`, `agendamentos`, `oportunidades`,
`vendas`, `venda_itens`, `lancamentos`, `atividades`, `conversas`, `mensagens`,
`fotos`.

Pontos-chave:

- **`produtos`** tem `tipo` (`aparelho` | `refil`), `intervalo_troca_meses` e
  `compativeis_ids` (`sql/025`) — a lista dos produtos compatíveis com este.
  A compatibilidade é de **mão dupla e de muitos para muitos**: a mesma vela
  serve três purificadores, e um purificador aceita dois refis. As duas listas
  são mantidas simétricas por `salvarProduto` — entrar na lista de A põe A na de
  B. A coluna antiga `aparelho_compativel_id` (um vínculo só, gravado no refil)
  continua na tabela como origem do backfill e é lida como retaguarda.
  Onde o ciclo de troca precisa de UM refil (agendar a próxima troca), vale o
  primeiro compatível — `refilDoAparelho`.
- **`clientes`** guarda VÁRIOS telefones em `telefones` (jsonb, `sql/016`):
  `[{numero, rotulo}]`. A coluna `telefone` continua e vale o PRIMEIRO da lista —
  é ela que o WhatsApp, a Ordem de Serviço e o Pedido leem, então nada disso
  precisou ser reescrito. Os campos do **cônjuge** (nome, telefone, CPF,
  nascimento) são do cliente, não do documento: a busca de clientes procura por
  eles, porque quem atende o telefone muitas vezes é o cônjuge e quem procura a
  ficha só lembra do nome dele. O titular tem `nascimento` (`sql/017`), que
  preenche sozinho o campo correspondente do Pedido de Venda.
  O webhook do WhatsApp reconhece o cliente por QUALQUER um dos telefones
  (`clienteTemNumero`), não só pelo principal — senão quem escreve do segundo
  número entra como lead, com cartão novo ao lado da ficha que já existe.
  Cliente **inativo** (`sql/028`) é quem tem `inativo_em` preenchido, com
  `motivo_inativacao` (`MOTIVOS_INATIVACAO`) e uma observação. Inativar ≠
  excluir: o histórico e o financeiro ficam; o que sai é o alarme — a lista de
  Clientes (filtro "Situação", ativos por padrão), as trocas de refil previstas
  do Painel e o selo "Troca de refil". Ele continua achável na busca de cliente
  (no fim, com selo) e no WhatsApp a conversa avisa que é inativo.
  `inativarCliente` resolve na hora o que estava em aberto, conforme a escolha:
  cancela os serviços agendados, fecha as negociações como perdidas e cancela
  as tarefas; o fato vira uma anotação no diário. Excluir quem já tem histórico
  (`clienteTemHistorico`) abre a inativação, com "excluir mesmo assim" ao lado.
- **`equipamentos`** = o aparelho instalado na casa do cliente; dele sai a
  previsão da próxima troca (`proximaTroca`). Cada um tem histórico próprio
  (`historicoDoEquipamento`): os serviços concluídos com `equipamento_id`
  (`sql/026`) apontando para ele — e, para os anteriores à migração, os que
  levam o aparelho ou um refil dele. Troca ou manutenção feita fora do sistema
  entra por `registrarServicoDoEquipamento`, como serviço já concluído (valor
  opcional; sem valor, nada vai para o caixa). Uma troca mais recente que a
  última move a troca em aberto, se ninguém a remarcou à mão.
- **`agendamentos`** = serviço em campo. Gera OS, pode entrar no caixa, cria o
  equipamento ao ser concluído e dispara o ciclo de refil.
  Status: `agendado` | `concluido` | `cancelado` | `reagendado` (`sql/024`).
  Os produtos do serviço estão em `produto_ids`, com a quantidade de cada um em
  `produto_quantidades` (jsonb, `sql/025`): trocar quatro refis na mesma visita
  é UMA linha com quantidade 4 — é ela que o valor do serviço e a Ordem de
  Serviço cobram. Produto ausente do mapa vale 1.
  **Reagendar ≠ remarcar**: remarcar MOVE o registro de dia; reagendar deixa o
  dia original no lugar como `reagendado` e cria um serviço novo na data
  combinada, ligados por `reagendado_para_id`/`reagendado_de_id`. O primeiro
  serve para corrigir um erro de digitação; o segundo para registrar que o
  cliente adiou — sem ele, a terceira remarcação some da história. As parcelas
  do caixa acompanham o serviço novo (não são recriadas, para não duplicar
  receita já recebida).
- **`atividades`** = diário de trabalho (ligação, WhatsApp, e-mail, visita,
  reunião, tarefa, nota). É **deliberadamente leve**: não move dinheiro nem gera
  documento. `pendente` = tarefa a fazer; `concluida` = histórico — a mesma linha
  em momentos diferentes, para não existirem duas listas que desandam.
  Resultado `retornar` **obriga** marcar a data do follow-up.
- **`oportunidades`** = a negociação (o cartão do funil). Tem `etapa`
  (contato → agendado → sem_resposta → adiado → proposta → negociacao →
  ganho/perdido; ver `sql/027`), `valor_estimado`,
  `ordem` (posição na coluna) e o vínculo com a `venda` que a fechou. Existe
  como tabela própria — e não como uma coluna `etapa` em `clientes` — porque o
  mesmo cliente negocia várias vezes ao longo dos anos e cada negociação precisa
  sobreviver como histórico. Ver `sql/009` e `CRM_WHATSAPP.md`.
- **`vendas` + `venda_itens`** com `tipo` (venda/orçamento), `canal`, `status`
  (proposta/confirmada/cancelada), totais gravados, condição de pagamento.
  A coluna `pagamentos` (jsonb, `sql/015`) guarda as **várias formas de pagamento**
  de uma mesma venda — R$ 500 de entrada em dinheiro mais R$ 2.500 em 3x no
  cartão. É jsonb e não tabela filha porque um pagamento não tem vida própria:
  nunca é lido nem editado sozinho, e é regravado junto com a venda. As colunas
  antigas (`forma_pagamento`, `condicao`, `entrada`, `parcelas`) continuam, agora
  **derivadas** dessa lista — é o que mantém o Pedido em DOCX/PDF funcionando.
- **`lancamentos`** = o caixa. `tipo` entrada/saída, `status` previsto/realizado,
  `vencimento` × `data_pagamento`, `parcela`/`parcelas`, e `origem`
  (`venda` | `agendamento` | `manual`) com o vínculo correspondente.

- **`conversas` + `mensagens`** = o WhatsApp. Uma conversa por número (o número é
  a identidade, não o cliente — mensagem chega de quem quiser); `mensagens` tem
  `wa_message_id` **unique**, que é o que torna o webhook idempotente. Quem
  escreve nelas é a Edge Function, não o navegador. Ver `sql/010` e a seção 6.
  As colunas `avatar_*` (migração 012) guardam a foto de perfil do WhatsApp do
  contato: o **caminho** no bucket privado, não a URL — a que o WhatsApp entrega
  expira em horas. Quem decide qual foto uma tela mostra é `fotoDoContato()`, no
  repositório: a do cadastro ganha, a do WhatsApp preenche o vazio.

**Rastreabilidade ("de onde veio isso?")**: agendamentos, vendas e oportunidades
guardam `origem_atividade_id`, formando uma corrente navegável — ver
`trilhaDeOrigem()`, `desdobramentosDe()` e o componente `TrilhaOrigem.jsx`. A
corrente completa é
`atividade → oportunidade → venda → agendamento → equipamento → próxima troca`.

### Migrações (`sql/`)

Numeradas 001→012, **idempotentes**, aplicadas manualmente no SQL Editor do
Supabase. Não há ferramenta de migração automática. Os arquivos são fortemente
comentados e explicam a intenção de cada decisão.

`007_seguranca_rls.sql` é o mais importante: a `ANON_KEY` é pública por natureza,
então **o que protege os dados é o RLS**, não a chave. Essa migração garante RLS
em todas as tabelas, incluindo as antigas criadas à mão no painel. A `008` remove
políticas por regra em vez de por nome.

---

## 5. Regras de negócio que precisam estar corretas

Concentradas em `src/data/financeiro.js` (JS puro, sem React nem Supabase — por
isso testável direto no Node):

- `somarMeses()` evita o overflow do `Date.setMonth`: 31/01 + 1 mês = **28/02**, não 03/03.
- `dividirCentavos()` distribui o resto centavo a centavo nas primeiras parcelas —
  a soma das parcelas bate **exatamente** com o total.
- `totaisDaVenda()`: por linha, `quantidade × unitário − desconto da linha`;
  depois `subtotal − desconto geral + frete`, nunca negativo.
- `planoDePagamentos()`: cada forma de pagamento gera as **suas** parcelas, com a
  forma dela — é assim que o caixa sabe quanto entrou em dinheiro e quanto no
  cartão. `resolverPagamentos()`: valor em branco vale "o restante", o que mantém
  a venda de uma forma só sem digitação. A soma das formas **tem** que fechar com
  o total: `salvarVenda` recusa o que não fecha, porque conta a receber que não
  bate com a venda é erro que só aparece no fechamento do mês.
- `resumoDoPeriodo()` fecha um intervalo qualquer — é o que faz o relatório ser
  semanal, mensal ou anual sem três funções quase iguais. `resumoDoMes()` virou
  um atalho dele. Devolve também as LINHAS que compõem os totais, que é o que o
  relatório em PDF imprime.
- `resumoDoMes()` usa **dois critérios distintos, de propósito**:
  - *realizado* → dinheiro que se moveu, pela `data_pagamento`;
  - *previsto* → o que vence no mês e ainda não foi quitado, pelo `vencimento`.

  Misturar os dois faria o relatório mentir.

Fluxos automáticos no `repository.js`:

- salvar venda/agendamento com `lancarFinanceiro` gera os lançamentos do plano de parcelas;
- concluir agendamento → cria o equipamento → agenda a próxima troca de refil;
- `darBaixa()` / `estornarLancamento()` / `removerDoFinanceiro()` mantêm caixa e
  origem coerentes.
- `ganharOportunidade()` pode abrir a venda correspondente, sempre como
  **proposta**: ganhar no funil não lança receita sozinho — quem gera parcelas e
  agenda a instalação continua sendo a confirmação da venda.
- `perderOportunidade()` **exige o motivo**, pela mesma razão que o resultado
  "retornar" de uma atividade exige a data do retorno.

---

## 6. Documentos (.docx / .pdf)

`src/os/` e `src/pedido/` seguem a mesma estrutura, com `documentos/docx.js`
compartilhado.

A geração **não usa template engine**: carrega o `reference.docx` oficial com
JSZip e edita o `word/document.xml` por spans de texto, preservando 100% do
visual — nada além das células mapeadas é tocado. Os modelos são tabelas de
nível superior, sem aninhamento e sem `vMerge` (mescla só horizontal, `gridSpan`).

Nome de arquivo padronizado: `ordem <cliente> <DD-MM-AAAA>.docx` e
`pedido <cliente> <DD-MM-AAAA>.docx`. Em modo dev, `window.__gerarOS` e
`window.__gerarPedido` ficam expostos para teste no navegador.

---

## 6.1 WhatsApp (Evolution Go + Edge Functions)

Único ponto do sistema com **servidor próprio**: três Edge Functions em
`supabase/functions/` (Deno/TypeScript), publicadas com o Supabase CLI.

| Função | JWT | Papel |
|---|---|---|
| `wa-enviar` | exige | envia texto (`POST /send/text`) ou arquivo (`POST /send/media`) e grava a mensagem |
| `wa-webhook` | **não** | recebe os eventos; tranca própria pelo `WEBHOOK_TOKEN` |
| `wa-status` | exige | estado da conexão e QR |

**Por que existem**: a chave da Evolution dá poder total sobre o WhatsApp, e
tudo que vai para o navegador é público — mesmo raciocínio da migração 007
sobre a `ANON_KEY`. O front nunca fala com a Evolution.

Detalhes que custaram tempo e não estão na documentação da Evolution:

- o header é `apikey`, e o valor é o **token da instância** (a chave global
  devolve 401 em tudo que é de instância);
- a API do Evolution **Go** não é a da versão Node: `POST /send/text`,
  `GET /instance/status`, `GET /instance/qr`, e o webhook é definido em
  `POST /instance/connect`;
- `POST /send/media` recusa foto que não seja JPG, PNG ou WebP e vídeo que não
  seja MP4; o resto (o `.mov` do iPhone, GIF) vai como documento. Áudio sai
  sempre como nota de voz, sem legenda. As regras estão em
  `_compartilhado/anexos.js`. O arquivo sobe direto do navegador para o bucket
  `whatsapp-midia`, num endereço que a `wa-enviar` libera, com teto de 50 MB;
- link vai como texto comum, **sem** o cartão de prévia. Existe `POST /send/link`,
  mas ela falha quando o site não responde e anexa a imagem do site inteira, sem
  reduzir;
- o número chega em E.164 e **sem o nono dígito**; o casamento com o cadastro
  usa `mesmoNumero()` de `lib/telefone.js`, que converte os dois lados antes de
  comparar. Errar isso não dá erro — só faz a conversa aparecer como número
  desconhecido. Há teste para o caso real em `scripts/testar-telefone.mjs`.

No repositório, o WhatsApp abre duas exceções ao padrão: `mensagens` não entra
na carga inicial (busca por conversa, sob demanda) e `assinarWhatsapp()` escuta
o Realtime — é o único dado que muda sem ninguém clicar em nada.

Segredos ficam em `supabase secrets` (nunca no `.env` do app):
`EVOLUTION_URL`, `EVOLUTION_TOKEN_INSTANCIA`, `EVOLUTION_INSTANCIA`,
`WEBHOOK_TOKEN`. Ver `CRM_WHATSAPP.md` para o desenho completo.

## 7. Autenticação

Login por **nome de usuário**, não por e-mail. `lib/auth.js` converte
`fernando` → `fernando@waterfall.app` antes de chamar o Supabase Auth (que é
baseado em e-mail). Invisível para quem usa; contas com e-mail real continuam
funcionando. O usuário logado fica em memória para gravar autoria (`criado_por`)
nos registros.

### Papéis e unidades (`sql/030`)

Fundação dos níveis de acesso, em dois eixos: o **papel** diz o que a pessoa
pode fazer (`gestao` | `distribuidor`) e a **unidade** diz de quem são os dados
que ela vê (a Waterfall, `tipo = 'casa'`, ou um distribuidor). Os registros vão
pertencer à unidade, não ao usuário — o vendedor do distribuidor enxerga a
mesma carteira que ele.

- `perfis` (um por usuário do Auth) e `unidades`. Conta nova ganha perfil
  **sem papel** por trigger, e sem papel não vê nada quando o filtro chegar;
  nunca nasce como gestão. Um trigger impede ficar sem nenhum gestor ativo.
- `eh_gestao()` e `minha_unidade()` são as funções que as políticas usarão.
- Todos os usuários que existiam viraram gestão da Waterfall. `criado_por`
  continua texto de exibição — não serve para segurança.

**O filtro (`sql/031`)**: clientes, equipamentos, agendamentos, oportunidades,
vendas, venda_itens, lançamentos, atividades e fotos têm `unidade_id`, e a
política `por_unidade` deixa a gestão ver tudo e os outros só a própria
unidade. Quem preenche a coluna é o trigger `definir_unidade`, nunca o app: o
registro é da unidade do **cliente** (agendar para o cliente do distribuidor
põe o serviço na agenda dele); sem cliente, segue a venda ou o agendamento, e
por fim quem criou — e, nas Edge Functions, que não têm usuário, a Waterfall.
Mudar a unidade de um cliente leva junto tudo que é dele
(`levar_dados_do_cliente`).

- `funcionarios`, `conversas`, `mensagens` e `whatsapp_estado` são só da
  gestão: o WhatsApp é um número só, o da Waterfall. `wa-enviar`, `wa-status`
  e `wa-avatar` também recusam quem não é gestão (`_compartilhado/acesso.ts`)
  — o `verify_jwt` só prova que a pessoa está logada.
- `produtos`: quem tem papel lê, só a gestão escreve.
- Storage: o caminho diz de quem é o arquivo (`<cliente>/…`, `perfil/<cliente>.jpg`,
  `produto/…`), e `arquivo_permitido()` confere a unidade do cliente. A `sql/033`
  tira as regras antigas do painel, que anulavam essa conferência.

**Na interface**: `navegacao.js` marca `soGestao` em WhatsApp, Financeiro e
Equipe — somem do menu e a rota volta para o início (`SoGestao` em App.jsx).
O distribuidor também não vê os atalhos de WhatsApp (ficha do cliente, cartão
do CRM) nem os botões de editar o catálogo. Quando existe distribuidor, a
gestão ganha o filtro e o selo de unidade na lista de clientes e escolhe a
unidade no cadastro — trocar ali leva a ficha inteira junto.

**Equipe** (`/equipe`, `pages/Equipe.jsx`): unidades de distribuidor e os
acessos (papel, unidade, ativo, senha). Criar login e trocar senha exigem a
chave de administrador, então passam pela Edge Function `usuarios`, que
confere `eh_gestao()` antes. O nome de login fica copiado em
`perfis.usuario` (`sql/032`), porque o navegador não lê `auth.users`.
- No app, `carregarPerfil()` roda junto com a carga e alimenta `papelAtual()`,
  `ehGestao()` e `unidadeAtual()` de `lib/auth.js`. Se falhar (migração não
  rodada), o login segue e o papel fica vazio. O papel na tela é só ajuste de
  interface; quem protege os dados é o RLS.

---

## 8. Interface

- Layout com **sidebar** fixa no desktop (colapso persistido em `localStorage`),
  `TopNav` e `BottomNav` no mobile — a navegação foi separada por tamanho de tela.
- Rotas: `/` dashboard, `/clientes`, `/clientes/:id`, `/produtos`, `/agenda`,
  `/agendamentos`, `/crm`, `/whatsapp`, `/vendas`, `/financeiro`, `/equipe`.
- A tela `/crm` se chama **CRM** no menu; no código ela continua sendo o "funil"
  (`pages/Funil.jsx`, `ETAPAS_FUNIL`, `resumoDoFunil`) — mesma separação de
  "Serviços", cuja rota e tabela seguem como `agendamentos`.
- O CRM (`/crm`) arrasta com o drag-and-drop nativo do HTML5 no desktop e, no
  celular, move pelo menu "Mover para…" do cartão — o DnD do HTML5 não existe no
  toque, e nenhuma biblioteca de arrasto foi adicionada.
- Dashboard com herói em tipo de display (saudação aleatória), mini-calendário,
  captura rápida e pendências atrasadas.
- Componentes de UI genéricos em `components/ui.jsx` (`Card`, `Page`, `Button`,
  `Field`, `Modal`, `Badge`, `Empty`, `inputCls`); ícones SVG em `icons.jsx`.
- Fotos (perfil de cliente e de produto) ficam em **bucket privado** do Storage;
  as URLs são assinadas em lote no carregamento (`fotoPerfilUrl`, `fotoUrl`).

---

## 9. Convenções ao mexer no código

1. **Português** em tudo: nomes, comentários, textos de tela.
2. Comentários explicam **por que**, não o quê — o código existente segue esse
   padrão de forma consistente. Mantenha-o.
3. Toda leitura/escrita de dados passa pelo `repository.js`. Telas não chamam
   Supabase direto.
4. Regra de dinheiro nova → `data/financeiro.js` + teste em `scripts/testar-*.mjs`.
5. Alteração de schema → **novo arquivo numerado** em `sql/`, idempotente e
   comentado. Nunca editar migração já aplicada.
6. Tabela nova → adicionar a `TABELAS` no repositório, mapear em
   `MIGRACAO_DA_TABELA` e **ligar RLS** na migração.
7. Sem TypeScript, sem framework de teste, sem gerenciador de estado. Não
   introduza nenhum dos três sem pedido explícito.
