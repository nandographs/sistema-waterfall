// Camada de dados do sistema.
// Persiste no Supabase (Postgres na nuvem). As telas usam list()/get() de
// forma síncrona, lendo de um cache em memória; carregarDados() popula esse
// cache uma vez, logo após o login (ver App.jsx). create/update/remove são
// assíncronos (fazem requisição de rede) e já atualizam o cache ao terminar.

import { supabase } from '../lib/supabaseClient.js'
import { BUCKET, BUCKET_WHATSAPP, comprimir, assinarUrl, assinarVarias } from '../lib/imagem.js'
import { somarDias, chaveOrdem, dataBR } from '../lib/datas.js'
import { formatarE164, mesmoNumero, clienteTemNumero } from '../lib/telefone.js'
import { usuarioAtual, definirPerfilAtual } from '../lib/auth.js'
import {
  PALETA_FUNIS, ETAPAS_FECHADAS, LIMITE_ETAPAS_ABERTAS, hexDaCor,
  negocioAberto, etapaFechada, ordenarFunis, ordenarEtapas, escolherPrincipal,
  etapaEquivalente, etiquetasDosNegocios,
} from '../lib/funis.js'
import {
  somarMeses, hojeISO, planoDeParcelas, totaisDaVenda, dividirCentavos,
  normalizarPagamentos, pagamentosDaCondicao, planoDePagamentos,
  resumoDosPagamentos, diferencaDosPagamentos, taxaDe, formatBRL, resolverPagamentos,
  competenciaDe, daFolha, folhaDoMes, somarMesesNoMes,
  CATEGORIA_VALE, CATEGORIA_SALARIO, ehAjuste, vencimentoDoSalario,
} from './financeiro.js'

// Reexportados: as telas importam tudo do repositório.
export { somarMeses, hojeISO, planoDeParcelas, totaisDaVenda }
export { resumoDoMes, resumoDoPeriodo, variacao, somarMesesNoMes, mesDe } from './financeiro.js'
export {
  FORMAS_PAGAMENTO, formatBRL, normalizarPagamentos, pagamentosDaCondicao, resolverPagamentos,
  diferencaDosPagamentos, resumoDosPagamentos, taxaDe, totalDasTaxas,
} from './financeiro.js'
// A folha de pagamento: quanto sobra do salário de cada um depois dos vales.
// A conta mora em financeiro.js porque é regra de dinheiro pura (ver lá).
export {
  contaSalario, folhaDoMes, competenciaDe, daFolha,
  CATEGORIA_SALARIO, CATEGORIA_VALE, CATEGORIAS_DA_FOLHA,
  CATEGORIA_AJUSTE, ehAjuste,
} from './financeiro.js'

const TABELAS = [
  'clientes', 'produtos', 'equipamentos', 'agendamentos',
  'oportunidades', 'vendas', 'venda_itens', 'lancamentos', 'atividades',
  'conversas', 'funcionarios', 'unidades', 'funis', 'funil_etapas',
]

const cache = {
  clientes: [],
  produtos: [],
  equipamentos: [],
  agendamentos: [],
  oportunidades: [],
  vendas: [],
  venda_itens: [],
  lancamentos: [],
  atividades: [],
  conversas: [],
  funcionarios: [],
  unidades: [],
  funis: [],
  funil_etapas: [],
}

// As MENSAGENS ficam fora do cache principal, guardadas por conversa e trazidas
// sob demanda. É a mesma razão da janela de 365 dias das atividades, levada um
// passo adiante: conversa de WhatsApp cresce sem limite, e carregar o histórico
// inteiro de todo mundo a cada login ficaria mais lento a cada mês.
const mensagensPorConversa = new Map()

function camelParaSnake(s) {
  return s.replace(/[A-Z]/g, (m) => '_' + m.toLowerCase())
}

function snakeParaCamel(s) {
  return s.replace(/_([a-z0-9])/g, (_, c) => c.toUpperCase())
}

// Campos que o app ANEXA ao item depois de carregar e que NÃO existem como
// coluna: as URLs assinadas das imagens, geradas em carregarDados() a partir do
// caminho no bucket (`fotoPerfil` -> `fotoPerfilUrl`, `foto` -> `fotoUrl`,
// `avatarPath` -> `avatarUrl`).
//
// Precisam sair aqui porque as telas devolvem o item INTEIRO para update() — a
// ficha do cliente faz exatamente isso ao editar os dados. Sem esta lista o
// PostgREST recebia `foto_perfil_url`, não achava a coluna e recusava a
// gravação inteira: o cadastro simplesmente não salvava.
const CAMPOS_SO_DO_APP = ['fotoPerfilUrl', 'fotoUrl', 'avatarUrl']

// Objeto do app -> linha do banco. Strings vazias viram null (colunas de
// data/uuid/numero não aceitam ''); id, criadoEm e os campos calculados acima
// nunca são enviados.
function paraColuna(dados) {
  const linha = {}
  for (const [chave, valor] of Object.entries(dados)) {
    if (chave === 'id' || chave === 'criadoEm' || CAMPOS_SO_DO_APP.includes(chave)) continue
    linha[camelParaSnake(chave)] = valor === '' ? null : valor
  }
  return linha
}

// Linha do banco -> objeto do app. null vira '' para os campos se comportarem
// como no localStorage (inputs controlados, comparações com truthy, etc.)
function paraApp(linha) {
  const item = {}
  for (const [chave, valor] of Object.entries(linha)) {
    item[snakeParaCamel(chave)] = valor === null ? '' : valor
  }
  return item
}

// Atividades crescem num ritmo diferente do resto: clientes e produtos são
// centenas, mas atividades são várias por dia, todo dia. Trazer o histórico
// inteiro a cada login iria ficando mais lento a cada ano.
//
// Então carregamos a janela recente MAIS tudo que estiver pendente, seja de
// quando for — uma tarefa esquecida há oito meses precisa continuar aparecendo,
// que é justamente quando ela mais importa.
const JANELA_ATIVIDADES_DIAS = 365

// Qual arquivo cria cada tabela — para o erro de "tabela não encontrada"
// mandar você para a migração certa em vez de sempre para a primeira.
const MIGRACAO_DA_TABELA = {
  lancamentos: 'sql/001_vendas_financeiro.sql',
  vendas: 'sql/001_vendas_financeiro.sql',
  venda_itens: 'sql/001_vendas_financeiro.sql',
  atividades: 'sql/005_agenda_atividades.sql',
  oportunidades: 'sql/009_crm_oportunidades.sql',
  conversas: 'sql/010_whatsapp.sql',
  mensagens: 'sql/010_whatsapp.sql',
  funcionarios: 'sql/019_conta_salario.sql',
  unidades: 'sql/030_perfis_e_unidades.sql',
  funis: 'sql/035_varios_funis.sql',
  funil_etapas: 'sql/035_varios_funis.sql',
}

// O PostgREST corta toda resposta num teto de linhas (o `max-rows` do projeto,
// mil por padrão). Quem passa desse tamanho — `clientes`, depois da importação
// das fichas de papel — vinha truncado no fim da ordem, e como a ordem é por
// `criado_em` o pedaço perdido era justamente o MAIS NOVO: o cliente recém
// cadastrado aparecia na tela (o create já o põe no cache) e sumia no F5.
// Por isso buscamos em páginas, até vir uma menor que a página.
const PAGINA = 1000

function consultar(tabela, de, ate) {
  const consulta = supabase.from(tabela).select('*')
  if (tabela === 'atividades') {
    const desde = somarDias(hojeISO(), -JANELA_ATIVIDADES_DIAS)
    consulta.or(`data.gte.${desde},status.eq.pendente`)
  }
  // O `id` desempata. A importação das fichas gravou centenas de clientes no
  // MESMO instante, e entre empates o Postgres não garante ordem nenhuma: cada
  // página vinha com um sorteio diferente, então uns clientes chegavam duas
  // vezes e outros não chegavam — sumiam da lista e da busca sem erro algum.
  return consulta
    .order('criado_em', { ascending: true })
    .order('id', { ascending: true })
    .range(de, ate)
}

// Uma tabela inteira, página a página. Devolve no mesmo formato do
// supabase-js ({ data, error }) para o tratamento de erro continuar um só.
async function buscarTudo(tabela) {
  // Por id: se um registro for gravado no meio da leitura e empurrar a página
  // seguinte, a mesma linha pode vir duas vezes. Repetida na lista, ela
  // quebrava o desenho (duas linhas com a mesma chave) e a contagem.
  const porId = new Map()
  for (let de = 0; ; de += PAGINA) {
    const resposta = await consultar(tabela, de, de + PAGINA - 1)
    if (resposta.error) return resposta
    for (const linha of resposta.data) porId.set(linha.id ?? `sem-id-${porId.size}`, linha)
    if (resposta.data.length < PAGINA) break
  }
  return { data: [...porId.values()], error: null }
}

// Busca as tabelas no Supabase e popula o cache em memória.
// Deve ser chamada uma vez após o login, antes de renderizar as telas.
export async function carregarDados() {
  const [respostas] = await Promise.all([
    Promise.all(TABELAS.map(buscarTudo)),
    carregarPerfil().catch((erro) => console.warn('Perfil não carregado:', erro)),
  ])
  respostas.forEach((resposta, i) => {
    if (resposta.error) {
      // Tabela não encontrada. São dois casos com a mesma cara:
      //   42P01   — o Postgres não tem a tabela: a migração não rodou.
      //   PGRST205 — a tabela existe, mas o cache de schema do PostgREST está
      //              velho e a API ainda não a enxerga.
      // O erro cru não ajuda em nada, então apontamos a saída de cada um.
      const naoEncontrada = resposta.error.code === '42P01' || resposta.error.code === 'PGRST205'
      if (naoEncontrada) {
        const migracao = MIGRACAO_DA_TABELA[TABELAS[i]] ?? 'sql/001_vendas_financeiro.sql'
        throw new Error(
          `A tabela "${TABELAS[i]}" não foi encontrada. ` +
          `Se você ainda não rodou a migração, rode ${migracao} no ` +
          'SQL Editor do Supabase. Se já rodou, o cache da API está desatualizado: ' +
          "execute NOTIFY pgrst, 'reload schema'; e recarregue esta página.",
        )
      }
      throw resposta.error
    }
    cache[TABELAS[i]] = resposta.data.map(paraApp)
  })

  // Fotos de perfil (cliente) e de produto ficam no bucket privado; anexamos a
  // URL de exibição em cada item para as telas usarem direto (c.fotoPerfilUrl / p.fotoUrl).
  const urlsClientes = await assinarVarias(cache.clientes.map((c) => c.fotoPerfil))
  cache.clientes = cache.clientes.map((c) => ({ ...c, fotoPerfilUrl: urlsClientes[c.fotoPerfil] || '' }))
  const urlsProdutos = await assinarVarias(cache.produtos.map((p) => p.foto))
  cache.produtos = cache.produtos.map((p) => ({ ...p, fotoUrl: urlsProdutos[p.foto] || '' }))

  // A foto de perfil do WhatsApp do contato (migração 012). Mesmo tratamento
  // das de cima, com uma diferença: outro bucket, porque é mídia que veio de
  // fora. Uma requisição só para todas as conversas.
  await assinarAvataresDasConversas()
}

// O perfil de quem logou (migração 030): papel e unidade. Diferente das
// tabelas acima, NÃO derruba o login quando falha — enquanto os dados não são
// filtrados por unidade, o sistema funciona inteiro sem ele, e a migração pode
// muito bem ser rodada depois do deploy. Sem perfil, o papel fica vazio.
async function carregarPerfil() {
  definirPerfilAtual(null)
  const { data: sessao } = await supabase.auth.getSession()
  const userId = sessao.session?.user?.id
  if (!userId) return
  const { data, error } = await supabase
    .from('perfis')
    .select('papel, unidade_id, ativo, unidades(nome, tipo)')
    .eq('user_id', userId)
    .maybeSingle()
  if (error) {
    console.warn('Perfil não carregado (rode sql/030_perfis_e_unidades.sql):', error.message)
    return
  }
  if (!data || !data.ativo) return
  definirPerfilAtual({
    papel: data.papel || '',
    unidadeId: data.unidade_id || '',
    unidadeNome: data.unidades?.nome || '',
    unidadeTipo: data.unidades?.tipo || '',
  })
}

async function assinarAvataresDasConversas() {
  const urls = await assinarVarias(cache.conversas.map((c) => c.avatarPath), BUCKET_WHATSAPP)
  cache.conversas = cache.conversas.map((c) => ({ ...c, avatarUrl: urls[c.avatarPath] || '' }))
}

// ---- Avisos de mudança ----
//
// O cache é um só para o app inteiro, mas cada tela guarda o seu próprio estado
// derivado dele. Sem um aviso, concluir um serviço numa tela deixava a outra
// mostrando o mundo de antes — na agenda, um serviço já feito continuava em
// "Atrasados". Quem precisa acompanhar assina aqui e se redesenha.
const ouvintesDeDados = new Set()

export function assinarDados(aoMudar) {
  ouvintesDeDados.add(aoMudar)
  return () => ouvintesDeDados.delete(aoMudar)
}

function avisarMudanca() {
  for (const ouvinte of ouvintesDeDados) ouvinte()
}

// Rebusca tabelas inteiras no banco. É o que traz o que mudou em OUTRO lugar —
// outro aparelho, outra aba, uma automação — já que carregarDados() só roda no
// login. A mesclagem com o item anterior preserva campos calculados no
// carregamento (fotoPerfilUrl, fotoUrl) que não vêm do banco.
export async function recarregarTabelas(nomes = ['agendamentos', 'atividades']) {
  for (const tabela of nomes) {
    if (!TABELAS.includes(tabela)) continue
    const { data, error } = await buscarTudo(tabela)
    if (error) throw error
    const anteriores = new Map(cache[tabela].map((i) => [i.id, i]))
    cache[tabela] = data.map((linha) => {
      const item = paraApp(linha)
      return { ...anteriores.get(item.id), ...item }
    })
  }
  avisarMudanca()
}

// Descarta do cache em memória o que o banco já apagou por cascata (ex.: os
// itens e lançamentos de uma venda excluída), para as telas não exibirem
// registros órfãos até o próximo carregamento.
function removerDoCache(tabela, condicao) {
  cache[tabela] = cache[tabela].filter((item) => !condicao(item))
}

function makeStore(tabela) {
  return {
    list: () => cache[tabela],
    get: (id) => cache[tabela].find((i) => i.id === id) ?? null,
    create: async (dados) => {
      const { data, error } = await supabase.from(tabela).insert(paraColuna(dados)).select().single()
      if (error) throw error
      const item = paraApp(data)
      cache[tabela] = [...cache[tabela], item]
      avisarMudanca()
      return item
    },
    update: async (id, dados) => {
      const { data, error } = await supabase.from(tabela).update(paraColuna(dados)).eq('id', id).select().single()
      if (error) throw error
      // Mescla sobre o item atual para preservar campos calculados que não vêm
      // do banco (ex.: fotoPerfilUrl / fotoUrl, gerados no carregamento).
      const item = { ...cache[tabela].find((i) => i.id === id), ...paraApp(data) }
      cache[tabela] = cache[tabela].map((i) => (i.id === id ? item : i))
      avisarMudanca()
      return item
    },
    remove: async (id) => {
      const { error } = await supabase.from(tabela).delete().eq('id', id)
      if (error) throw error
      cache[tabela] = cache[tabela].filter((i) => i.id !== id)
      avisarMudanca()
    },
  }
}

// Cliente: { nome, telefone, email, cpfCnpj, endereco, numeroComplemento,
//            bairro, cidade, uf, cep, observacoes,
//            criadoPor (nome de usuário de quem cadastrou; ver lib/auth.js),
//            inativoEm, motivoInativacao, obsInativacao (ver inativarCliente) }
export const clientes = makeStore('clientes')

// Produto: { nome, codigo (SKU/referência, opcional — usado na busca),
//            tipo: 'aparelho' | 'refil' | 'acessorio' | 'outro', valor,
//            cor (opcional), unidade (ver UNIDADES; vazio = 'un'),
//            intervaloTrocaMeses (refil),
//            compativeisIds (produtos compatíveis com este, nos DOIS sentidos;
//              migração 025 — antes era aparelhoCompativelId, um vínculo só) }
export const produtos = makeStore('produtos')

// O catálogo não é só equipamento: acessório (mangueira, conexão, torneira) e
// "outro" (serviço, taxa, frete cobrado como item) também entram na venda.
// Só aparelho e refil participam do agendamento automático de troca.
export const TIPOS_PRODUTO = {
  aparelho: 'Aparelho',
  refil: 'Refil',
  acessorio: 'Acessório',
  outro: 'Outro',
}

// Unidade de venda ('un' é peça inteira; 'm' e as outras medidas aceitam
// fração). A tabela mora em lib/unidades.js porque os documentos em PDF também
// precisam dela — ver o comentário de lá.
export { UNIDADES, unidadeDo, siglaUnidade, quantidadeComUnidade } from '../lib/unidades.js'

// Nome como ele aparece no pedido e nas listas: a cor faz parte da identidade
// do item quando existe ("Torneira — Branca").
export const nomeCompletoProduto = (produto) =>
  produto ? (produto.cor ? `${produto.nome} — ${produto.cor}` : produto.nome) : ''

// Equipamento do cliente: { clienteId, produtoId, dataInstalacao, dataUltimaTroca }
export const equipamentos = makeStore('equipamentos')

// Oportunidade (a negociação — o cartão do funil): { clienteId, titulo,
//          funilId, etapa (a CHAVE da etapa dentro do funil; 'ganho' e
//          'perdido' são as mesmas em todo funil — ver a migração 035),
//          valorEstimado, produtoId, canal, responsavel, dataPrevista, observacoes,
//          ordem (posição na coluna), motivoPerda, fechadaEm,
//          vendaId (a venda que fechou o negócio),
//          origemAtividadeId (a ligação de onde ela nasceu) }
// É o elo que faltava entre a atividade e a venda: o período em que o negócio
// já existe mas ainda não tem pedido montado — ver a migração 009.
export const oportunidades = makeStore('oportunidades')

// Funil (migração 035): { nome, cor (chave de PALETA_FUNIS), principal, ordem }
// Cada um é um quadro do CRM. O principal recebe os leads do WhatsApp.
export const funis = makeStore('funis')

// Etapa de um funil: { funilId, chave, nome, tipo: 'aberta'|'ganho'|'perdido', ordem }
// A oportunidade aponta para (funilId, chave). Todo funil tem uma etapa
// 'ganho' e uma 'perdido', que podem ser renomeadas mas não removidas.
export const funilEtapas = makeStore('funil_etapas')

// Venda (documento comercial): { numero, clienteId, data, validadeDias,
//          tipo: 'venda'|'orcamento', canal, status: 'proposta'|'confirmada'|'cancelada',
//          subtotal, desconto, frete, total,
//          formaPagamento, condicao: 'a_vista'|'parcelado', entrada, parcelas, primeiroVencimento,
//          consultor, consultorTelefone, distribuidor, distribuidorTelefone,
//          entregaTipo, entregaEndereco, entregaPrevisao, observacoes,
//          pedidoNumero, pedidoEmitidoEm (rastreabilidade do documento gerado) }
export const vendas = makeStore('vendas')

// Item da venda: { vendaId, produtoId, descricao, quantidade, valorUnitario,
//                  desconto, valorTotal, ordem }
export const vendaItens = makeStore('venda_itens')

// Lançamento (o caixa único): { tipo: 'entrada'|'saida', status: 'previsto'|'realizado',
//          descricao, categoria, valor, vencimento, dataPagamento, formaPagamento,
//          parcela, parcelas, origem: 'venda'|'agendamento'|'manual',
//          clienteId, vendaId, agendamentoId, observacoes,
//          funcionarioId, competencia ('AAAA-MM') — quando a saída sai do
//          salário de alguém (vale/adiantamento ou o próprio salário) }
// Toda cobrança do sistema — venda ou agendamento avulso — vira lançamento aqui.
// Uma venda em 3x gera 3 lançamentos, cada um com seu vencimento.
export const lancamentos = makeStore('lancamentos')

// Funcionário (a folha de pagamento): { nome, cargo, telefone, salario,
//          diaPagamento, admissao, ativo, observacoes, criadoPor }
// O salário aqui é a MÉTRICA da conta salário: vales e o pagamento do mês são
// lançamentos comuns, vinculados por funcionarioId + competencia, e o saldo é
// calculado a partir deles (contaSalario, em financeiro.js). Não existe saldo
// guardado — ver o comentário da migração 019.
export const funcionarios = makeStore('funcionarios')

// Unidade (de quem são os dados; migração 030): { nome, tipo: 'casa'|'distribuidor', ativa }
// A gestão recebe todas; os outros papéis, só a própria — é o RLS que decide.
export const unidades = makeStore('unidades')

export const TIPOS_UNIDADE = { casa: 'Waterfall', distribuidor: 'Distribuidor' }

export const nomeDaUnidade = (id) => unidades.get(id)?.nome || ''

// Só faz sentido mostrar "de qual unidade é" quando existe mais de uma. Com a
// Waterfall sozinha, o filtro e o selo seriam ruído em toda tela.
export const haDistribuidores = () => unidades.list().some((u) => u.tipo === 'distribuidor')

// O selo vai só no que NÃO é da Waterfall: é a exceção que precisa aparecer.
export function unidadeForaDaCasa(registro) {
  const unidade = unidades.get(registro?.unidadeId)
  return unidade && unidade.tipo !== 'casa' ? unidade : null
}

// O que muda de unidade junto com o cliente — o que `levar_dados_do_cliente`
// (migração 031) atualiza no banco, para o cache rebuscar.
export const TABELAS_DO_CLIENTE = [
  'equipamentos', 'agendamentos', 'oportunidades', 'vendas', 'venda_itens', 'lancamentos', 'atividades',
]

export async function salvarUnidade(form) {
  const dados = { nome: String(form.nome || '').trim(), tipo: 'distribuidor', ativa: form.ativa !== false }
  if (!dados.nome) throw new Error('Dê um nome à unidade.')
  return form.id ? unidades.update(form.id, dados) : unidades.create(dados)
}

// ---- Equipe: quem usa o sistema (perfis, migração 030) ----
//
// Fora do cache: só a tela de Equipe precisa, e só a gestão consegue ler os
// perfis dos outros. A chave é `user_id`, não `id` — por isso não é um makeStore.

export async function listarPerfis() {
  const { data, error } = await supabase.from('perfis').select('*').order('nome')
  if (error) throw error
  return data.map(paraApp)
}

export async function salvarPerfil(userId, { nome, papel, unidadeId, ativo }) {
  const { error } = await supabase
    .from('perfis')
    .update(paraColuna({ nome, papel, unidadeId, ativo }))
    .eq('user_id', userId)
  if (error) throw traduzirErroDoPerfil(error)
}

// Criar login e trocar senha precisam da chave de administrador do Supabase,
// que não pode vir para o navegador — quem faz é a Edge Function `usuarios`,
// que antes confere se quem pediu é da gestão.
export async function criarUsuario({ usuario, senha, nome, papel, unidadeId }) {
  return chamarUsuarios({ acao: 'criar', usuario, senha, nome, papel, unidadeId })
}

export async function trocarSenha(userId, senha) {
  return chamarUsuarios({ acao: 'senha', userId, senha })
}

async function chamarUsuarios(corpo) {
  const { data, error } = await supabase.functions.invoke('usuarios', { body: corpo })
  if (error) {
    // O supabase-js esconde o corpo da resposta de erro no `context`; é lá que
    // vem o motivo em português ("esse usuário já existe").
    const detalhe = await error.context?.json?.().catch(() => null)
    if (detalhe?.erro) throw new Error(detalhe.erro)
    if (error.name === 'FunctionsFetchError' || error.context?.status === 404) {
      throw new Error('A função "usuarios" não está publicada. Rode: npx supabase functions deploy usuarios')
    }
    throw error
  }
  return data
}

function traduzirErroDoPerfil(error) {
  if (/pelo menos um usu/i.test(error.message || '')) {
    return new Error('O sistema precisa de pelo menos um usuário da gestão ativo.')
  }
  if (error.code === '23514') return new Error('Quem tem papel precisa ter uma unidade.')
  return error
}

// Atividade (o diário de trabalho): { data, hora, duracaoMin,
//          tipo: 'ligacao'|'whatsapp'|'email'|'visita'|'reuniao'|'tarefa'|'nota',
//          titulo, descricao, status: 'pendente'|'concluida'|'cancelada',
//          resultado: 'sucesso'|'retornar'|'sem_resposta'|'recusado', concluidaEm,
//          clienteId (opcional — tarefa interna não tem cliente), responsavel,
//          origemAtividadeId, agendamentoId, vendaId }
// Uma atividade PENDENTE é uma tarefa; concluída, vira histórico. São a mesma
// coisa em momentos diferentes — ver o comentário da migração 005.
export const atividades = makeStore('atividades')

// Agendamento: { clienteId, data, hora, tipo: 'instalacao'|'troca_refil'|'manutencao'|'visita',
//                status: 'agendado'|'concluido'|'cancelado'|'reagendado', observacoes,
//                produtoIds (lista de produtos do serviço; uuid[]),
//                produtoQuantidades ({ produtoId: quantidade }; ausente = 1),
//                produtoId (1º produto — mantido p/ financeiro e Ordem de Serviço),
//                valor, formaPagamento, parcelas,
//                statusPagamento: 'pago'|'pendente', lancamentoId (1º lançamento vinculado),
//                vendaOrigemId (venda que gerou este agendamento, se houver),
//                osNumero, osEmitidaEm (rastreabilidade da Ordem de Serviço gerada),
//                criadoPor, automatico (ver autorDoAgendamento),
//                reagendadoParaId / reagendadoDeId / motivoReagendamento
//                (os dois lados de um reagendamento — ver reagendarAgendamento) }
// O status 'reagendado' encerra o registro do dia original: o serviço não
// aconteceu ali, foi para outra data, e o rastro fica no lugar.
export const agendamentos = makeStore('agendamentos')

// ---- Helpers de domínio ----

// FORMAS_PAGAMENTO mora em financeiro.js (o plano de parcelas precisa do rótulo
// para nomear os lançamentos) e é reexportado lá em cima, junto com o resto.

export const TIPOS_AGENDAMENTO = {
  instalacao: 'Instalação',
  troca_refil: 'Troca de refil',
  manutencao: 'Manutenção',
  visita: 'Visita',
}

export const STATUS_AGENDAMENTO = {
  agendado: 'Agendado',
  concluido: 'Concluído',
  cancelado: 'Cancelado',
  reagendado: 'Reagendado',
}

// A cor e o texto da etiqueta de status. Mora aqui porque a mesma etiqueta
// aparece na lista de Serviços, na ficha do cliente e no pop-up de detalhes —
// quando ela era copiada em cada tela, um status novo aparecia certo numa e
// mentia nas outras.
export function badgeDoAgendamento(a) {
  const cores = { agendado: 'sky', concluido: 'green', cancelado: 'red', reagendado: 'amber' }
  const status = a?.status || ''
  return [cores[status] || 'slate', STATUS_AGENDAMENTO[status] || status]
}

// Cancelado e reagendado são os dois jeitos de um serviço NÃO acontecer no dia
// em que estava marcado. Nenhum dos dois gera Ordem de Serviço, entra no caixa
// ou conta como visita do mês — no reagendado, quem faz tudo isso é o registro
// novo, na data nova. Sem esta função, um serviço reagendado seria contado duas
// vezes em todo lugar que só sabia perguntar `status !== 'cancelado'`.
export const agendamentoEncerrado = (a) =>
  a?.status === 'cancelado' || a?.status === 'reagendado'

export const TIPOS_ATIVIDADE = {
  ligacao: 'Ligação',
  whatsapp: 'WhatsApp',
  email: 'E-mail',
  visita: 'Visita',
  reuniao: 'Reunião',
  tarefa: 'Tarefa',
  nota: 'Anotação',
}

// Como o contato terminou. `retornar` é especial: escolhê-lo obriga a marcar a
// data da volta (ver salvarAtividade) — é a regra que impede um cliente de
// simplesmente sumir da sua cabeça depois de um "me liga semana que vem".
export const RESULTADOS_ATIVIDADE = {
  sucesso: 'Resolvido',
  retornar: 'Retornar depois',
  sem_resposta: 'Sem resposta',
  recusado: 'Sem interesse',
}

// Anotação não é tarefa: ela nasce concluída, porque é o registro de algo que
// já aconteceu, não algo a fazer.
export const TIPOS_SEM_PENDENCIA = ['nota']

export const STATUS_VENDA = {
  proposta: 'Proposta',
  confirmada: 'Confirmada',
  cancelada: 'Cancelada',
}

// As etapas do funil deixaram de ser uma constante: desde a migração 035 cada
// funil tem as suas, editáveis (ver "---- Funis ----" mais abaixo). O que
// continua fixo é o que FECHA um negócio — 'ganho' e 'perdido' —, porque é por
// essas duas chaves que o resto do sistema sabe que a negociação acabou.
export { ETAPAS_FECHADAS, PALETA_FUNIS, LIMITE_ETAPAS_ABERTAS, hexDaCor, negocioAberto, etapaFechada, etapaEquivalente }

export const CANAIS_OPORTUNIDADE = {
  indicacao: 'Indicação',
  whatsapp: 'WhatsApp',
  instagram: 'Instagram',
  loja: 'Loja',
  telefone: 'Telefone',
  site: 'Site',
  outro: 'Outro',
}

// Perder sem motivo não ensina nada — e é justamente o registro que, somado ao
// longo de um ano, diz se o problema é preço, prazo ou atendimento.
export const MOTIVOS_PERDA = {
  preco: 'Preço',
  sem_retorno: 'Sumiu / não respondeu',
  concorrente: 'Comprou de outro',
  sem_interesse: 'Não tinha interesse',
  fora_area: 'Fora da área de atendimento',
  outro: 'Outro',
}

export const CANAIS_VENDA = {
  loja: 'Loja',
  whatsapp: 'WhatsApp',
  telefone: 'Telefone',
  externo: 'Externo',
}

// Categorias das saídas (contas a pagar). As entradas usam 'venda' ou 'servico'.
export const CATEGORIAS_SAIDA = {
  fornecedor: 'Fornecedor',
  estoque: 'Compra de estoque',
  salario: 'Salários e pró-labore',
  // Adiantamento: sai do caixa como qualquer conta, mas é abatido do salário
  // do mês em vez de virar despesa nova — senão a folha contaria em dobro.
  vale: 'Vale / adiantamento',
  imposto: 'Impostos e taxas',
  aluguel: 'Aluguel',
  veiculo: 'Veículo e combustível',
  marketing: 'Marketing',
  outros: 'Outros',
  // Acerta o caixa com o extrato; não conta como despesa (ver CATEGORIA_AJUSTE).
  ajuste: 'Ajuste de saldo',
}

// formatBRL mora em financeiro.js (ver a reexportação no topo).

export function formatData(iso) {
  return dataBR(iso) || '—'
}


// Monta a linha de endereço completa do cliente para exibição
export function enderecoCompleto(cliente) {
  const partes = []
  if (cliente.endereco) {
    partes.push(cliente.numeroComplemento ? `${cliente.endereco}, ${cliente.numeroComplemento}` : cliente.endereco)
  }
  if (cliente.bairro) partes.push(cliente.bairro)
  const cidadeUf = [cliente.cidade, cliente.uf].filter(Boolean).join(' - ')
  if (cidadeUf) partes.push(cidadeUf)
  if (cliente.cep) partes.push(`CEP ${cliente.cep}`)
  return partes.join(' — ')
}

// ---- Cliente inativo ----

// Por que o cliente deixou de ser atendido. Vocabulário fechado, como
// MOTIVOS_PERDA: é o que, somado, diz quantos dá para reconquistar
// ("concorrente", "mudou" para perto) e quantos não ("faleceu").
export const MOTIVOS_INATIVACAO = {
  mudou: 'Mudou-se',
  concorrente: 'Trocou de marca',
  retirou: 'Retirou o aparelho',
  sem_contato: 'Não quer mais contato',
  faleceu: 'Faleceu',
  outro: 'Outro',
}

// A negociação aberta de quem foi inativado fecha como perdida — com o motivo
// de perda mais próximo do motivo da inativação, para o relatório do funil
// continuar dizendo alguma coisa.
const PERDA_DA_INATIVACAO = {
  mudou: 'fora_area',
  concorrente: 'concorrente',
  sem_contato: 'sem_interesse',
}

// Inativo é quem tem data de inativação; o resto (inclusive todo cadastro
// anterior à migração 028) é ativo.
export const clienteInativo = (cliente) => !!cliente?.inativoEm

export function textoInativacao(cliente) {
  if (!clienteInativo(cliente)) return ''
  const motivo = MOTIVOS_INATIVACAO[cliente.motivoInativacao] || cliente.motivoInativacao
  return [`Inativo desde ${formatData(cliente.inativoEm)}`, motivo].filter(Boolean).join(' · ')
}

// O que ainda está em aberto no nome do cliente. É o que o modal de inativação
// mostra ANTES de confirmar: inativar quem tem visita marcada amanhã sem
// resolver a visita deixa o técnico batendo numa porta que não é mais cliente.
// O "a receber" é só informativo — dívida não some porque o cliente saiu.
export function pendenciasDoCliente(clienteId) {
  return {
    servicos: agendamentos
      .list()
      .filter((a) => a.clienteId === clienteId && a.status === 'agendado')
      .sort((a, b) => String(a.data || '').localeCompare(String(b.data || ''))),
    negociacoes: oportunidades
      .list()
      .filter((o) => o.clienteId === clienteId && negocioAberto(o)),
    tarefas: atividades
      .list()
      .filter((a) => a.clienteId === clienteId && a.status === 'pendente'),
    aReceber: lancamentos
      .list()
      .filter((l) => l.clienteId === clienteId && l.tipo === 'entrada' && l.status === 'previsto')
      .reduce((soma, l) => soma + Number(l.valor || 0), 0),
  }
}

// Já existe algo no nome do cliente? É o que decide se "Excluir" ainda é uma
// opção honesta ou se apagaria história — a mesma regra de excluirFuncionario.
export function clienteTemHistorico(clienteId) {
  const doCliente = (x) => x.clienteId === clienteId
  return (
    vendas.list().some(doCliente) ||
    agendamentos.list().some(doCliente) ||
    equipamentos.list().some(doCliente) ||
    lancamentos.list().some(doCliente) ||
    oportunidades.list().some(doCliente)
  )
}

// Inativa o cliente e, conforme a escolha de quem inativa, resolve o que estava
// em aberto: cancela os serviços agendados (o que também tira do caixa as
// parcelas ainda não pagas deles), fecha as negociações como perdidas e
// cancela as tarefas. Nada é apagado, e o fato fica no diário do cliente.
export async function inativarCliente(id, {
  motivo, observacao = '', cancelarServicos = true, perderNegociacoes = true, cancelarTarefas = true,
} = {}) {
  if (!motivo) {
    throw new Error('Escolha o motivo: é ele que diz, mais tarde, se vale tentar trazer o cliente de volta.')
  }
  const pendencias = pendenciasDoCliente(id)

  // O cliente primeiro: se a migração 028 não rodou, a gravação falha aqui,
  // antes de cancelar serviço de quem acabaria continuando ativo.
  const cliente = await clientes.update(id, {
    inativoEm: hojeISO(),
    motivoInativacao: motivo,
    obsInativacao: String(observacao || '').trim(),
  }).catch(explicarColunaFaltante)

  if (cancelarServicos) {
    for (const ag of pendencias.servicos) await mudarStatusAgendamento(ag.id, 'cancelado')
  }
  if (perderNegociacoes) {
    for (const o of pendencias.negociacoes) {
      await perderOportunidade(o.id, { motivo: PERDA_DA_INATIVACAO[motivo] || 'outro' })
    }
  }
  if (cancelarTarefas) {
    for (const t of pendencias.tarefas) await cancelarAtividade(t.id)
  }

  await salvarAtividade({
    tipo: 'nota',
    status: 'concluida',
    resultado: 'sucesso',
    clienteId: id,
    data: hojeISO(),
    titulo: 'Cliente inativado',
    descricao: [MOTIVOS_INATIVACAO[motivo], String(observacao || '').trim()].filter(Boolean).join(' — '),
  })

  return cliente
}

// Volta o cliente à ativa. A inativação anterior fica registrada no diário;
// o que foi cancelado ao inativar continua cancelado — reabrir serviço ou
// negociação é decisão de cada caso, não efeito colateral.
export async function reativarCliente(id) {
  const cliente = await clientes.update(id, { inativoEm: '', motivoInativacao: '', obsInativacao: '' })
  await salvarAtividade({
    tipo: 'nota',
    status: 'concluida',
    resultado: 'sucesso',
    clienteId: id,
    data: hojeISO(),
    titulo: 'Cliente reativado',
  })
  return cliente
}

// ---- Caixa: sincronia ----

// Reconcilia os lançamentos de uma origem (venda ou agendamento) com o plano
// recalculado. Casa parcela a parcela para PRESERVAR as baixas já dadas — quem
// já pagou continua pago mesmo se o valor ou a data mudarem depois.
async function sincronizarLancamentos(vinculo, plano) {
  const chave = 'vendaId' in vinculo ? 'vendaId' : 'agendamentoId'
  const alvo = vinculo[chave]

  const atuais = lancamentos
    .list()
    .filter((l) => l[chave] === alvo)
    .sort((a, b) => Number(a.parcela || 0) - Number(b.parcela || 0))

  const total = Math.max(atuais.length, plano.length)
  for (let i = 0; i < total; i++) {
    const existente = atuais[i]
    const novo = plano[i]

    if (existente && novo) {
      const dados = { ...novo }
      if (existente.status === 'realizado') {
        dados.status = 'realizado'
        dados.dataPagamento = existente.dataPagamento
      }
      await lancamentos.update(existente.id, dados)
    } else if (novo) {
      await lancamentos.create({ ...novo, ...vinculo })
    } else if (existente.status === 'realizado') {
      // Dinheiro que ENTROU não desaparece do caixa. A parcela sobrando perde o
      // vínculo com a origem e vira um lançamento manual: continua no histórico
      // e no relatório do mês, mas deixa de ser recalculada.
      //
      // Sem isso, cancelar uma venda paga ou desligar o financeiro de um serviço
      // já recebido apagaria receita real do relatório.
      await lancamentos.update(existente.id, { [chave]: '', origem: 'manual' })
    } else {
      await lancamentos.remove(existente.id)
    }
  }

  return lancamentos.list().filter((l) => l[chave] === alvo)
}

// ---- Vendas ----

// Grava a venda, seus itens e o financeiro correspondente.
//
// Só venda CONFIRMADA vira dinheiro no caixa: uma proposta ainda não é receita,
// e cancelar limpa os lançamentos previstos (os já pagos são preservados pela
// sincronização, para não sumir com dinheiro que de fato entrou).
// `opcoes.agendarServicos = false` para quando a tela já cuida do serviço por
// conta própria (ex.: o cadastro rápido do cliente, que registra um aparelho
// que JÁ está instalado e portanto não precisa de visita de instalação).
// As migrações são rodadas à mão, no SQL Editor. Quando uma delas ainda não
// rodou, o PostgREST recusa a gravação com um "Could not find the 'x' column"
// que não diz o que fazer a respeito. Aqui isso vira a instrução.
const MIGRACAO_DA_COLUNA = {
  pagamentos: 'sql/015_pagamentos_da_venda.sql',
  telefones: 'sql/016_telefones_e_conjuge.sql',
  conjuge_nome: 'sql/016_telefones_e_conjuge.sql',
  conjuge_telefone: 'sql/016_telefones_e_conjuge.sql',
  conjuge_cpf: 'sql/016_telefones_e_conjuge.sql',
  conjuge_nascimento: 'sql/016_telefones_e_conjuge.sql',
  nascimento: 'sql/017_nascimento_do_cliente.sql',
  taxa_cartao: 'sql/021_taxa_do_cartao.sql',
  intervalo_troca_meses: 'sql/022_intervalo_troca_combinado.sql',
  criado_por: 'sql/023_autor_do_agendamento.sql',
  automatico: 'sql/023_autor_do_agendamento.sql',
  compativeis_ids: 'sql/025_compatibilidade_e_quantidade.sql',
  produto_quantidades: 'sql/025_compatibilidade_e_quantidade.sql',
  reagendado_para_id: 'sql/024_reagendamento.sql',
  reagendado_de_id: 'sql/024_reagendamento.sql',
  motivo_reagendamento: 'sql/024_reagendamento.sql',
  equipamento_id: 'sql/026_servico_do_equipamento.sql',
  inativo_em: 'sql/028_cliente_inativo.sql',
  motivo_inativacao: 'sql/028_cliente_inativo.sql',
  obs_inativacao: 'sql/028_cliente_inativo.sql',
}

export function explicarColunaFaltante(erro) {
  const texto = `${erro?.message || ''} ${erro?.details || ''}`
  if (erro?.code === 'PGRST204') {
    const coluna = Object.keys(MIGRACAO_DA_COLUNA).find((c) => texto.includes(`'${c}'`))
    if (coluna) {
      throw new Error(
        `A coluna "${coluna}" ainda não existe no banco. Rode ${MIGRACAO_DA_COLUNA[coluna]} ` +
        'no SQL Editor do Supabase. Se já rodou, o cache da API está desatualizado: ' +
        "execute NOTIFY pgrst, 'reload schema'; e recarregue esta página.",
      )
    }
  }
  throw erro
}

export async function salvarVenda(form, itensForm, opcoes = {}) {
  const itens = (itensForm || []).filter((item) => item.produtoId || String(item.descricao || '').trim())
  const { subtotal, total } = totaisDaVenda(itens, form.desconto, form.frete)

  // AS FORMAS DE PAGAMENTO (migração 015).
  //
  // Quem manda a lista (o formulário de venda) segue com ela. Quem não manda —
  // a proposta criada pelo funil, uma venda gravada antes da migração — tem a
  // condição antiga convertida em lista aqui. Daqui para baixo existe um
  // caminho só, e nenhum "se tem lista, senão…" espalhado pelo resto.
  const informados = normalizarPagamentos(resolverPagamentos(form.pagamentos, total))
  const pagamentos = informados.length
    ? informados
    : pagamentosDaCondicao({
        total,
        formaPagamento: form.formaPagamento,
        condicao: form.condicao,
        entrada: form.entrada,
        parcelas: form.parcelas,
        primeiroVencimento: form.primeiroVencimento,
      })

  // Um plano que não fecha com o total gera contas a receber que somam menos
  // (ou mais) que a venda — e aí o cliente aparece devendo o que não deve, ou o
  // relatório do mês conta dinheiro que não existe. É erro de dinheiro: para
  // aqui, em vez de gravar torto e descobrir no fechamento.
  const diferenca = diferencaDosPagamentos(total, pagamentos)
  if (pagamentos.length && diferenca !== 0) {
    const falta = Math.abs(diferenca) / 100
    throw new Error(
      diferenca > 0
        ? `As formas de pagamento somam ${formatBRL(total - falta)}, ${formatBRL(falta)} a menos que o total da venda (${formatBRL(total)}). Distribua o restante antes de salvar.`
        : `As formas de pagamento somam ${formatBRL(total + falta)}, ${formatBRL(falta)} a mais que o total da venda (${formatBRL(total)}).`,
    )
  }

  // O resumo (forma principal, condição, entrada, parcelas) é DERIVADO da lista,
  // nunca digitado à parte — é o que impede a coluna `forma_pagamento` de
  // discordar das formas de fato registradas. Sem pagamento nenhum (orçamento
  // zerado), os campos antigos passam como estão.
  const resumo = resumoDosPagamentos(pagamentos, form.data)

  const dados = {
    ...form,
    subtotal,
    total,
    desconto: Number(form.desconto || 0),
    frete: Number(form.frete || 0),
    validadeDias: form.validadeDias === '' ? '' : Number(form.validadeDias),
    pagamentos,
    ...(resumo ?? {
      entrada: Number(form.entrada || 0),
      parcelas: Math.max(1, Number(form.parcelas || 1)),
    }),
  }
  delete dados.itens

  // Intervalo de troca combinado na venda (migração 022). Só vai para o banco
  // quando preenchido — ou quando é preciso apagar um que já existia —, para
  // quem ainda não rodou a migração só esbarrar nela ao usar.
  const intervalo = Math.floor(Number(form.intervaloTrocaMeses) || 0)
  if (intervalo > 0) dados.intervaloTrocaMeses = intervalo
  else if (form.id && vendas.get(form.id)?.intervaloTrocaMeses) dados.intervaloTrocaMeses = ''
  else delete dados.intervaloTrocaMeses

  const venda = form.id
    ? await vendas.update(form.id, dados).catch(explicarColunaFaltante)
    : await vendas.create(dados).catch(explicarColunaFaltante)

  // Itens não têm estado próprio (nada de pagamento neles), então regravar é
  // mais simples e seguro do que reconciliar linha a linha.
  for (const antigo of vendaItens.list().filter((i) => i.vendaId === venda.id)) {
    await vendaItens.remove(antigo.id)
  }
  let ordem = 0
  for (const item of itens) {
    const bruto = Number(item.quantidade || 0) * Number(item.valorUnitario || 0)
    await vendaItens.create({
      vendaId: venda.id,
      produtoId: item.produtoId || '',
      descricao: item.descricao || produtos.get(item.produtoId)?.nome || '',
      // A unidade é congelada no item, como a descrição: mudar depois a
      // unidade do produto não pode reescrever o que já foi vendido.
      unidade: item.unidade || produtos.get(item.produtoId)?.unidade || 'un',
      quantidade: Number(item.quantidade || 1),
      valorUnitario: Number(item.valorUnitario || 0),
      desconto: Number(item.desconto || 0),
      valorTotal: Math.max(0, bruto - Number(item.desconto || 0)),
      ordem: ordem++,
    })
  }

  // Cada forma de pagamento gera as SUAS parcelas, com a forma dela — é assim
  // que o caixa sabe que R$ 500 entraram em dinheiro hoje e R$ 2.500 entram no
  // cartão em três vezes. Usa a lista local, e não `venda.pagamentos`, para o
  // financeiro sair certo mesmo se o banco ainda não tiver a coluna nova.
  const plano = venda.status === 'confirmada' && venda.lancarFinanceiro !== false
    ? planoDePagamentos({
        descricao: `Venda ${venda.numero || ''}`.trim(),
        clienteId: venda.clienteId,
        pagamentos,
        data: venda.data,
        origem: 'venda',
      })
    : []
  await sincronizarLancamentos({ vendaId: venda.id }, plano)

  if (venda.status === 'confirmada' && opcoes.agendarServicos !== false) {
    await agendarServicosDaVenda(venda)
  }

  return venda
}

// Confirmar uma venda já deixa o serviço na agenda: aparelho vendido vira uma
// instalação; refil vendido sozinho vira uma troca.
//
// O agendamento nasce com valor ZERO de propósito — quem cobra é a venda. Se
// ele tivesse valor, geraria lançamentos próprios e o mesmo dinheiro apareceria
// duas vezes no caixa.
export async function agendarServicosDaVenda(venda) {
  const jaAgendado = agendamentos.list().some((a) => a.vendaOrigemId === venda.id)
  if (jaAgendado) return []

  const itens = itensDaVenda(venda.id)
  const produtosVendidos = itens.map((i) => produtos.get(i.produtoId)).filter(Boolean)
  // Quem vendeu quatro refis vai instalar quatro: a quantidade da venda segue
  // para o serviço, e dali para a Ordem de Serviço.
  const quantidadeVendida = (produtoId) => {
    const total = itens
      .filter((i) => i.produtoId === produtoId)
      .reduce((soma, i) => soma + (Number(i.quantidade) || 0), 0)
    return total > 1 ? total : 1
  }
  const aparelhos = produtosVendidos.filter((p) => p.tipo === 'aparelho')
  const refis = produtosVendidos.filter((p) => p.tipo === 'refil')

  // A data de referência é quando o produto chega ao cliente.
  const dataBase = venda.entregaPrevisao || venda.data || hojeISO()
  // O intervalo combinado segue no agendamento: é por ele que a conclusão
  // sabe, lá na frente, quantos meses contar para a próxima troca.
  const combinado = Number(venda.intervaloTrocaMeses) || 0
  const criados = []

  // Aparelho na venda: instala tudo numa visita só. Sem aparelho, mas com
  // refil: é uma troca.
  const alvo = aparelhos.length
    ? { tipo: 'instalacao', produtos: [...aparelhos, ...refis] }
    : (refis.length ? { tipo: 'troca_refil', produtos: refis } : null)
  if (!alvo) return []

  criados.push(await agendamentos.create({
    clienteId: venda.clienteId,
    data: dataBase,
    tipo: alvo.tipo,
    status: 'agendado',
    observacoes: `Gerado pela venda ${venda.numero || ''}`.trim(),
    produtoIds: alvo.produtos.map((p) => p.id),
    produtoQuantidades: Object.fromEntries(
      alvo.produtos
        .map((p) => [p.id, quantidadeVendida(p.id)])
        .filter(([, quantidade]) => quantidade > 1),
    ),
    produtoId: alvo.produtos[0].id,
    valor: 0,
    formaPagamento: venda.formaPagamento || 'pix',
    parcelas: 1,
    statusPagamento: 'pendente',
    vendaOrigemId: venda.id,
    ...(combinado ? { intervaloTrocaMeses: combinado } : {}),
    criadoPor: usuarioAtual(),
    automatico: true,
  }).catch(explicarColunaFaltante))

  // Vender o aparelho já deixa a primeira troca de refil na agenda, contada a
  // partir da entrega — sem esperar a instalação ser concluída. Se a instalação
  // atrasar, é só remarcar; concluí-la não duplica, porque já existe uma aberta.
  for (const aparelho of aparelhos) {
    const troca = await agendarTrocaDeRefil({
      clienteId: venda.clienteId,
      refil: refilDoAparelho(aparelho),
      dataBase,
      meses: combinado,
      observacoes: `1ª troca de refil do ${aparelho.nome}.`,
    })
    if (troca) criados.push(troca)
  }

  return criados
}

export function itensDaVenda(vendaId) {
  return vendaItens
    .list()
    .filter((i) => i.vendaId === vendaId)
    .sort((a, b) => Number(a.ordem || 0) - Number(b.ordem || 0))
}

export function lancamentosDaVenda(vendaId) {
  return lancamentos
    .list()
    .filter((l) => l.vendaId === vendaId)
    .sort((a, b) => Number(a.parcela || 0) - Number(b.parcela || 0))
}

// Exclui a venda inteira. No banco os itens e os lançamentos caem por cascata
// (ver a migração); aqui limpamos o cache em memória para as telas acompanharem.
export async function excluirVenda(vendaId) {
  await vendas.remove(vendaId)
  removerDoCache('venda_itens', (i) => i.vendaId === vendaId)
  removerDoCache('lancamentos', (l) => l.vendaId === vendaId)
}

// ---- WhatsApp ----
//
// Duas exceções conscientes ao padrão do repositório, e o motivo de cada uma:
//
//   1. VOLUME. `conversas` são poucas e entram na carga inicial como qualquer
//      tabela. `mensagens` não: `carregarMensagens()` busca sob demanda e
//      guarda por conversa.
//
//   2. CHEGADA ASSÍNCRONA. Uma mensagem nova entra pela Edge Function
//      `wa-webhook`, não por uma ação da tela. `assinarWhatsapp()` escuta o
//      Realtime do Postgres e atualiza o cache sozinho. É a única parte do
//      sistema em que o dado muda sem ninguém ter clicado em nada — por isso
//      ela fica contida aqui dentro, e não espalhada pelas telas.
//
// O envio NÃO fala com a Evolution: chama a Edge Function `wa-enviar`, que
// guarda a chave. Ver a seção 3.1 do CRM_WHATSAPP.md.

export const conversas = makeStore('conversas')

const ordenarPorRecente = (a, b) =>
  String(b.ultimaEm || '').localeCompare(String(a.ultimaEm || ''))

// ---- Qual número está em uso ----
//
// Desde a migração 034 cada usuário tem o próprio número, e a gestão escolhe
// com qual está atendendo — o dela, o da empresa ou o de alguém da equipe. A
// escolha fica no navegador: é preferência de quem está na frente da tela, e
// cada pessoa da gestão pode estar num número diferente ao mesmo tempo.
//
// O que cada um PODE ver não é decidido aqui, e sim pelo RLS (pode_usar_instancia).
const CHAVE_NUMERO = 'whatsappNumero'
let numeroSelecionado = (() => {
  try { return localStorage.getItem(CHAVE_NUMERO) || '' } catch { return '' }
})()

export const numeroEmUso = () => numeroSelecionado

export function usarNumero(instancia) {
  numeroSelecionado = instancia || ''
  try { localStorage.setItem(CHAVE_NUMERO, numeroSelecionado) } catch { /* modo privado */ }
}

// Os números que esta pessoa pode usar, com o dono de cada um. Só o banco —
// nenhuma chamada à Evolution, então pode ser chamado à vontade.
export async function numerosWhatsapp() {
  const { data, error } = await supabase.functions.invoke('wa-status', { body: { acao: 'listar' } })
  if (error) throw new Error(await motivoDaFuncao(error, 'não foi possível listar os números'))
  return data
}

// A caixa de entrada: conversas da mais recente para a mais antiga. Com
// `instancia`, só as daquele número.
export function conversasRecentes({ incluirArquivadas = false, instancia = '' } = {}) {
  return conversas
    .list()
    .filter((c) => (incluirArquivadas ? true : !c.arquivada))
    .filter((c) => !instancia || c.instancia === instancia)
    .sort(ordenarPorRecente)
}

// A conversa de um cliente.
//
// Duas passadas, e a ordem importa. Primeiro pelo VÍNCULO (`cliente_id`), que é
// o que o webhook grava quando reconhece o número. Se não houver nenhuma
// vinculada, procura por QUALQUER UM dos telefones dele — a conversa pode ter
// chegado do fixo de casa ou do celular da esposa, ou ter nascido antes de a
// pessoa virar cadastro, e nesses casos ela existe sem `cliente_id`.
//
// Sem a segunda passada, sair da ficha e escrever abriria uma conversa nova ao
// lado de uma que já existe, partindo o histórico em dois.
//
// `instancia`: só a conversa com aquele número seu. A tela do WhatsApp precisa
// disso — abrir a conversa que o cliente tem com OUTRO vendedor, estando no seu
// número, mandaria a resposta pelo número errado. As outras telas (a foto na
// ficha, o contador do cartão) aceitam qualquer uma, a do número em uso primeiro.
export function conversaDoCliente(clienteId, { instancia = '' } = {}) {
  if (!clienteId) return null
  const doNumero = (c) => !instancia || c.instancia === instancia

  const vinculada = conversas
    .list()
    .filter((c) => c.clienteId === clienteId && doNumero(c))
    .sort(primeiroONumeroEmUso)[0]
  if (vinculada) return vinculada

  const cliente = clientes.get(clienteId)
  if (!cliente) return null
  return conversas
    .list()
    .filter((c) => !c.clienteId && doNumero(c) && clienteTemNumero(cliente, c.numero))
    .sort(primeiroONumeroEmUso)[0] ?? null
}

// A do número em uso na frente; entre as do mesmo grupo, a mais recente.
const primeiroONumeroEmUso = (a, b) =>
  (b.instancia === numeroSelecionado) - (a.instancia === numeroSelecionado) || ordenarPorRecente(a, b)

// A conversa de um telefone solto — o lead do funil, que ainda não tem cadastro
// e por isso não tem `clienteId` para procurar.
export function conversaDoNumero(telefone, { instancia = '' } = {}) {
  if (!telefone) return null
  return conversas
    .list()
    .filter((c) => (!instancia || c.instancia === instancia) && mesmoNumero(c.numero, telefone))
    .sort(primeiroONumeroEmUso)[0] ?? null
}

// ---- Qual foto aparece ----
//
// O ÚNICO lugar do sistema que responde "que imagem eu mostro desta pessoa?".
// Existe porque a resposta agora tem duas fontes, e espalhar a regra por cinco
// telas é como elas passam a discordar entre si.
//
// A ORDEM, e o motivo dela:
//
//   1. A foto do CADASTRO ganha. Foi você quem tirou, na ficha, de propósito —
//      normalmente é o rosto do cliente ou o resultado de um trabalho. A do
//      WhatsApp é a que a pessoa escolheu para o mundo, e às vezes é uma
//      paisagem, o cachorro dela ou nada.
//
//   2. Depois, a do WHATSAPP. É o que preenche o vazio: cliente sem foto na
//      ficha e, principalmente, o LEAD — o número que escreveu ontem e ainda
//      não é ninguém no cadastro. É aí que essa foto muda mais o dia a dia:
//      dá rosto a quem, até então, era só um número na coluna do funil.
//
//   3. Nada. A tela decide o que fazer (iniciais, ícone) — não é assunto daqui.
export function fotoDoContato({ clienteId, conversaId, telefone } = {}) {
  const cliente = clienteId ? clientes.get(clienteId) : null
  if (cliente?.fotoPerfilUrl) return cliente.fotoPerfilUrl

  // `conversaDoCliente` já procura por todos os telefones do cadastro; o
  // `conversaDoNumero` que sobra é para o LEAD — o número solto do funil, que
  // ainda não é cliente e por isso não tem de onde tirar uma lista.
  const conversa =
    (conversaId ? conversas.get(conversaId) : null) ??
    conversaDoCliente(clienteId) ??
    conversaDoNumero(telefone)

  return conversa?.avatarUrl || ''
}

// Pede à Edge Function que confira as fotos que faltam ou envelheceram.
//
// SILENCIOSA POR PROJETO: é enfeite. Se a Evolution estiver fora do ar, a tela
// continua com as iniciais e ninguém recebe um erro que não pode resolver. O
// retorno diz se algo mudou, para a tela só se redesenhar quando valeu a pena.
export async function atualizarAvatares({ conversaIds, forcar = false } = {}) {
  try {
    const { data, error } = await supabase.functions.invoke('wa-avatar', {
      body: { conversaIds, forcar },
    })
    if (error || !data?.atualizadas) return 0

    // As conversas mudaram no banco; o cache precisa das linhas novas e de URLs
    // assinadas para os caminhos novos.
    const { data: linhas } = await supabase.from('conversas').select('*')
    if (linhas) {
      const anteriores = new Map(cache.conversas.map((c) => [c.id, c]))
      cache.conversas = linhas.map((linha) => {
        const item = paraApp(linha)
        return { ...anteriores.get(item.id), ...item }
      })
      await assinarAvataresDasConversas()
    }
    return data.atualizadas
  } catch {
    return 0
  }
}

// Quantas mensagens novas há de um cliente — o número do contador no cartão do
// CRM. Cliente sem conversa devolve 0, e não null: a tela não precisa saber se
// esse cliente já conversou algum dia.
export function naoLidasDoCliente(clienteId) {
  if (!clienteId) return 0
  return conversas
    .list()
    .filter((c) => c.clienteId === clienteId)
    .reduce((soma, c) => soma + Number(c.naoLidas || 0), 0)
}

export function mensagensDaConversa(conversaId) {
  return mensagensPorConversa.get(conversaId) ?? []
}

export function naoLidasDaConversa(conversaId) {
  return Number(conversas.get(conversaId)?.naoLidas || 0)
}

// Busca o histórico de uma conversa. `limite` corta pelas mais recentes — quem
// abre uma conversa quer ver o fim dela, não o começo de dois anos atrás.
export async function carregarMensagens(conversaId, limite = 200) {
  if (!conversaId) return []
  const { data, error } = await supabase
    .from('mensagens')
    .select('*')
    .eq('conversa_id', conversaId)
    .order('ocorrido_em', { ascending: false })
    .limit(limite)
  if (error) throw error

  const lista = data.map(paraApp).reverse()

  // Foto e áudio ficam no bucket privado `whatsapp-midia`; a tela recebe a URL
  // pronta em `midiaUrl`, assinada numa requisição só para a conversa inteira.
  // Falhar aqui não pode esconder as mensagens: sem URL o balão mostra o aviso
  // de mídia indisponível, e o texto continua legível.
  const urls = await assinarVarias(lista.map((m) => m.midiaPath), BUCKET_WHATSAPP).catch(() => ({}))
  const comMidia = lista.map((m) => (m.midiaPath ? { ...m, midiaUrl: urls[m.midiaPath] || '' } : m))

  mensagensPorConversa.set(conversaId, comMidia)
  return comMidia
}

// Marca a conversa como lida. Abrir é ler: o contador zera aqui e some do
// cartão do CRM no mesmo instante, porque os dois olham para a mesma linha.
export async function marcarConversaLida(conversaId) {
  const conversa = conversas.get(conversaId)
  if (!conversa || Number(conversa.naoLidas || 0) === 0) return conversa
  return conversas.update(conversaId, { naoLidas: 0 })
}

// Número que chegou sem cadastro: liga a conversa a um cliente existente.
export async function vincularConversaACliente(conversaId, clienteId) {
  return conversas.update(conversaId, { clienteId })
}

// ---- Anotações da conversa ----
//
// São `atividades` com `tipo = 'nota'` — não uma tabela nova. O motivo está na
// migração 014: a anotação já existia no sistema e já aparecia na ficha do
// cliente; o que faltava era ela saber de qual conversa e de qual negociação
// estava falando.
//
// A consequência é o que torna isto útil no balcão: a nota escrita aqui é o
// MESMO registro que o cartão do CRM mostra. Não há cópia para sair de sincronia
// — é uma linha só, lida de três lugares.

// A negociação a que uma conversa pertence, para pendurar a nota nela.
// Prioriza a aberta: o cartão que está sendo trabalhado é o que outro atendente
// vai abrir. Sem nenhuma aberta, vale a mais recente — melhor a nota aparecer
// num cartão fechado do que em lugar nenhum.
export function oportunidadeDaConversa(conversaId, clienteId) {
  const daConversa = oportunidades.list().filter((o) => o.conversaId === conversaId)
  const doCliente = clienteId ? oportunidades.list().filter((o) => o.clienteId === clienteId) : []
  const candidatas = [...new Set([...daConversa, ...doCliente])]
  return (
    candidatas.find(negocioAberto) ??
    candidatas.sort((a, b) => String(b.criadoEm || '').localeCompare(String(a.criadoEm || '')))[0] ??
    null
  )
}

export function notasDaConversa(conversaId) {
  if (!conversaId) return []
  return atividades
    .list()
    .filter((a) => a.tipo === 'nota' && a.conversaId === conversaId)
    .sort((a, b) => String(b.criadoEm || '').localeCompare(String(a.criadoEm || '')))
}

// As notas de um cartão do funil — a mesma coisa, olhada pelo outro lado.
export function notasDaOportunidade(oportunidadeId) {
  if (!oportunidadeId) return []
  return atividades
    .list()
    .filter((a) => a.tipo === 'nota' && a.oportunidadeId === oportunidadeId)
    .sort((a, b) => String(b.criadoEm || '').localeCompare(String(a.criadoEm || '')))
}

export async function anotarNaConversa(conversa, texto) {
  const limpo = String(texto || '').trim()
  if (!limpo || !conversa?.id) return null

  const cartao = oportunidadeDaConversa(conversa.id, conversa.clienteId)

  return atividades.create({
    tipo: 'nota',
    descricao: limpo,
    // Nota nasce concluída: é registro do que já aconteceu, não tarefa a fazer.
    // É a mesma regra do TIPOS_SEM_PENDENCIA — repeti-la aqui é o que impede a
    // anotação de aparecer como pendência atrasada na agenda de alguém.
    status: 'concluida',
    data: hojeISO(),
    concluidaEm: hojeISO(),
    conversaId: conversa.id,
    clienteId: conversa.clienteId || null,
    oportunidadeId: cartao?.id || null,
    criadoPor: usuarioAtual(),
    responsavel: usuarioAtual(),
  })
}

export async function apagarNota(notaId) {
  return atividades.remove(notaId)
}

// Garante que a conversa com um CLIENTE apareça no funil.
//
// O webhook abre cartão para quem NÃO é cliente (o lead). Quem já é cliente
// ficava de fora de propósito: não se abre negociação a cada "bom dia" de quem
// já está na base, senão o funil vira a caixa de entrada com outro nome.
//
// O que muda aqui é a INTENÇÃO. Sair da ficha do cliente e escrever para ele é
// um ato deliberado — você foi atrás da pessoa. Isso é começo de negociação, e
// merece cartão.
//
// A trava é `negocioAberto`: se já existe negociação em andamento com essa
// pessoa, a conversa pertence a ela, e um cartão novo só dividiria a história
// em dois lugares.
export async function garantirOportunidadeDoCliente(clienteId, conversaId) {
  if (!clienteId) return null

  const emAberto = oportunidades
    .list()
    .find((o) => o.clienteId === clienteId && negocioAberto(o))
  if (emAberto) {
    // Cartão que existia antes da conversa passa a conhecê-la — é o que faz o
    // botão de conversar do cartão cair no fio certo.
    if (!emAberto.conversaId && conversaId) {
      return oportunidades.update(emAberto.id, { conversaId })
    }
    return emAberto
  }

  const cliente = clientes.get(clienteId)
  return salvarOportunidade({
    clienteId,
    conversaId: conversaId || null,
    titulo: cliente?.nome ? `${cliente.nome} (WhatsApp)` : 'Contato pelo WhatsApp',
    // Conversa nova entra no principal, como o lead que o webhook abre.
    funilId: funilPrincipal()?.id || '',
    canal: 'whatsapp',
  })
}

// Tira (ou devolve) a conversa da caixa de entrada.
//
// Arquivar NÃO apaga nada: o fio e as mensagens continuam no banco, e a conversa
// volta a aparecer se a pessoa escrever de novo — porque o webhook atualiza
// `ultima_em` e quem lista escolhe se quer ver as arquivadas. É o "resolvido",
// não o "sumiu".
export async function arquivarConversa(conversaId, arquivada = true) {
  return conversas.update(conversaId, { arquivada })
}

// Cria o cliente a partir do contato e amarra tudo que já existe dele.
//
// São três coisas numa só, e é justamente por isso que mora aqui e não na tela:
// deixar a tela orquestrar isso é como um dos três passos acaba esquecido.
//
//   1. cria o cliente;
//   2. liga a conversa a ele — o histórico do WhatsApp passa a aparecer na
//      ficha, e não some numa conversa órfã;
//   3. adota o cartão que o lead já tinha no funil, em vez de criar outro. A
//      negociação continua na etapa em que estava, com o histórico dela. Sem
//      este passo você teria dois cartões da mesma pessoa: o lead antigo e o
//      cliente novo.
export async function cadastrarClienteDaConversa(conversaId, dadosDoCliente) {
  const cliente = await clientes.create({ ...dadosDoCliente, criadoPor: usuarioAtual() })

  await conversas.update(conversaId, { clienteId: cliente.id })

  // `contatoNome`/`contatoTelefone` eram a identidade provisória do lead. Agora
  // que existe cadastro, quem responde por isso é o cliente — deixá-los para
  // trás faria o cartão mostrar o nome velho se o cliente mudar de nome depois.
  const cartoes = oportunidades.list().filter((o) => o.conversaId === conversaId && !o.clienteId)
  for (const cartao of cartoes) {
    await oportunidades.update(cartao.id, {
      clienteId: cliente.id,
      contatoNome: '',
      contatoTelefone: '',
    })
  }

  return cliente
}

// Envia pelo WhatsApp. Quem fala com a Evolution é a Edge Function; daqui só
// sai o texto e o destino, com o JWT da sessão que o Supabase já anexa.
//
// Com `anexo` ({ arquivo, nome, tipo }, montado por `prepararAnexo` em
// lib/anexos.js), o texto vira a legenda. O arquivo vai direto do navegador para
// o bucket privado, num endereço que a `wa-enviar` libera só para esta conversa.
//
// Conversa nova (sem `conversaId`) sai pelo número em uso; a que já existe sai
// pelo número dela — quem decide é a `wa-enviar`.
export async function enviarMensagemWhatsapp({ conversaId, clienteId, numero, texto, oportunidadeId, instancia, anexo }) {
  const destino = {
    conversaId: conversaId || undefined,
    clienteId: clienteId || undefined,
    numero: numero || undefined,
    instancia: (conversaId ? '' : (instancia || numeroSelecionado)) || undefined,
  }

  let anexoEnviado
  if (anexo) {
    const { data: lugar, error: recusa } = await supabase.functions.invoke('wa-enviar', {
      body: { acao: 'preparar_anexo', ...destino, nome: anexo.nome, tamanho: anexo.arquivo.size },
    })
    if (recusa) throw new Error(await motivoDaFuncao(recusa, 'não foi possível enviar o arquivo'))

    const { error: falhaUpload } = await supabase.storage
      .from(BUCKET_WHATSAPP)
      .uploadToSignedUrl(lugar.caminho, lugar.token, anexo.arquivo)
    if (falhaUpload) throw new Error(`O arquivo não subiu: ${falhaUpload.message}`)

    destino.conversaId = lugar.conversaId
    anexoEnviado = { caminho: lugar.caminho, tipo: anexo.tipo, nome: anexo.nome }
  }

  const { data, error } = await supabase.functions.invoke('wa-enviar', {
    body: {
      ...destino,
      texto,
      anexo: anexoEnviado,
      oportunidadeId: oportunidadeId || undefined,
      enviadoPor: usuarioAtual(),
    },
  })

  // A função devolve o motivo real da recusa (número inexistente no WhatsApp,
  // instância caída). Repassar isso é o que evita o "erro ao enviar" genérico
  // que não ajuda ninguém.
  if (error) {
    let detalhe = ''
    try {
      const corpo = await error.context?.json?.()
      detalhe = corpo?.detalhe || corpo?.erro || ''
    } catch { /* resposta sem corpo JSON */ }
    throw new Error(detalhe || error.message || 'não foi possível enviar')
  }

  // Recarrega a conversa afetada para a tela mostrar a mensagem que acabou de
  // sair, sem esperar o eco do Realtime.
  if (data?.conversaId) {
    await recarregarConversa(data.conversaId)
    await carregarMensagens(data.conversaId)
  }
  return data
}

// ---- Mensagens agendadas (migração 036) ----
//
// O navegador só LÊ a tabela. Agendar e cancelar passam pela Edge Function
// `wa-agendar`, que confere tudo no servidor; quem envia na hora marcada é o
// relógio (`wa-relogio`). Por isso aqui não há cache: a lista é de uma conversa
// só, pequena, e o Realtime avisa quando ela muda.

// O que aparece acima do campo de texto: o que ainda vai sair e o que não saiu
// nos últimos 7 dias. Enviada e cancelada somem — a enviada já está no chat.
export async function carregarAgendadas(conversaId) {
  if (!conversaId) return []
  const desde = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString()
  const { data, error } = await supabase
    .from('mensagens_agendadas')
    .select('id, texto, enviar_em, status, erro')
    .eq('conversa_id', conversaId)
    .or(`status.in.(pendente,enviando),and(status.eq.erro,enviar_em.gte.${desde})`)
    .order('enviar_em', { ascending: true })
  if (error) throw error
  return data.map(paraApp)
}

// `quando`: o valor do campo de data e hora ("2026-11-27T14:30"), em Brasília.
export async function agendarMensagem({ conversaId, texto, quando }) {
  const { data, error } = await supabase.functions.invoke('wa-agendar', {
    body: { acao: 'agendar', conversaId, texto, quando },
  })
  if (error) throw new Error(await motivoDaFuncao(error, 'não foi possível agendar'))
  return paraApp(data.agendada)
}

export async function cancelarAgendada(id) {
  const { error } = await supabase.functions.invoke('wa-agendar', { body: { acao: 'cancelar', id } })
  if (error) throw new Error(await motivoDaFuncao(error, 'não foi possível cancelar'))
}

// Avisa quando uma agendada desta conversa muda (o relógio enviou, deu erro,
// outra pessoa cancelou). Devolve a função de desligar.
export function assinarAgendadas(conversaId, aoMudar) {
  if (!conversaId) return () => {}
  const canal = supabase
    .channel(`agendadas-${crypto.randomUUID()}`)
    .on('postgres_changes', {
      event: '*', schema: 'public', table: 'mensagens_agendadas', filter: `conversa_id=eq.${conversaId}`,
    }, () => aoMudar?.())
    .subscribe()
  return () => supabase.removeChannel(canal)
}

// O motivo real que a Edge Function devolveu, em vez do "non-2xx status code"
// genérico do cliente do Supabase.
async function motivoDaFuncao(error, padrao) {
  try {
    const corpo = await error.context?.json?.()
    return corpo?.erro || corpo?.detalhe || error.message || padrao
  } catch {
    return error.message || padrao
  }
}

// Estado da conexão, e se o webhook está mudo. A própria verificação regrava o
// webhook na Evolution quando o número está conectado — ver wa-status.
// `comQr`: só a janela de conectar pede. Ler o QR com o número desconectado
// faz a Evolution subir a instância — não pode acontecer na verificação de rotina.
//
// Sem `instancia`, vale o número em uso (e, sem ele, o da pessoa).
export async function statusWhatsapp({ comQr = false, instancia = '' } = {}) {
  const { data, error } = await supabase.functions.invoke('wa-status', {
    body: { acao: comQr ? 'qr' : 'verificar', instancia: instancia || numeroSelecionado || undefined },
  })
  if (error) throw new Error(await motivoDaFuncao(error, 'não foi possível falar com o WhatsApp'))
  return data
}

// Liga a instância já com o webhook configurado e devolve o QR. É o ÚNICO jeito
// certo de parear: pelo painel da Evolution, o número conecta sem webhook e
// nada chega ao sistema (foi o que aconteceu em setembro de 2026).
//
// `novo`: conectar o PRÓPRIO celular — quem ainda não tem número ganha um.
// Sem ele, reconecta o número indicado (ou o em uso).
export async function conectarWhatsapp({ instancia = '', novo = false } = {}) {
  const { data, error } = await supabase.functions.invoke('wa-status', {
    body: { acao: 'conectar', novo, instancia: novo ? undefined : (instancia || numeroSelecionado || undefined) },
  })
  if (error) throw new Error(await motivoDaFuncao(error, 'não foi possível iniciar a conexão'))
  return data
}

// Tira o celular do sistema — o mesmo que "sair" em Dispositivos conectados.
// Para voltar, é ler o QR de novo.
export async function desconectarWhatsapp(instancia) {
  const { data, error } = await supabase.functions.invoke('wa-status', { body: { acao: 'desconectar', instancia } })
  if (error) throw new Error(await motivoDaFuncao(error, 'não foi possível desconectar'))
  return data
}

// Derruba e refaz a conexão sem deslogar: para o número que está conectado e
// parou de receber.
export async function reiniciarWhatsapp(instancia) {
  const { data, error } = await supabase.functions.invoke('wa-status', { body: { acao: 'reiniciar', instancia } })
  if (error) throw new Error(await motivoDaFuncao(error, 'não foi possível reiniciar'))
  return data
}

async function recarregarConversa(conversaId) {
  const { data, error } = await supabase.from('conversas').select('*').eq('id', conversaId).maybeSingle()
  if (error || !data) return null
  const item = paraApp(data)

  // `avatarUrl` não vem do banco: é assinada no carregamento. Sem reassinar
  // aqui, toda conversa recarregada — e o Realtime recarrega a cada mensagem —
  // perderia a foto e voltaria para as iniciais.
  const anterior = cache.conversas.find((c) => c.id === conversaId)
  item.avatarUrl = item.avatarPath === anterior?.avatarPath
    ? (anterior?.avatarUrl || '')
    : await assinarUrl(item.avatarPath, BUCKET_WHATSAPP).catch(() => '')

  const existe = cache.conversas.some((c) => c.id === conversaId)
  cache.conversas = existe
    ? cache.conversas.map((c) => (c.id === conversaId ? item : c))
    : [...cache.conversas, item]
  return item
}

// Assina as mudanças que chegam sozinhas. Devolve a função de cancelar, para a
// tela desligar no unmount.
export function assinarWhatsapp(aoMudar) {
  // Nome único por assinatura: mais de uma tela escuta ao mesmo tempo (o CRM
  // pelo contador, a caixa de entrada pela conversa), e dois canais com o mesmo
  // tópico se atropelam no Supabase.
  const canal = supabase
    .channel(`whatsapp-${crypto.randomUUID()}`)
    .on('postgres_changes', { event: '*', schema: 'public', table: 'mensagens' }, async (evento) => {
      const linha = evento.new ?? evento.old
      const conversaId = linha?.conversa_id
      if (!conversaId) return
      // Só recarrega a conversa que já está aberta na tela: puxar o histórico
      // de todas a cada mensagem seria trabalho jogado fora.
      if (mensagensPorConversa.has(conversaId)) await carregarMensagens(conversaId)
      await recarregarConversa(conversaId)
      aoMudar?.()
    })
    .on('postgres_changes', { event: '*', schema: 'public', table: 'conversas' }, async (evento) => {
      const id = evento.new?.id ?? evento.old?.id
      if (evento.eventType === 'DELETE') {
        cache.conversas = cache.conversas.filter((c) => c.id !== id)
      } else if (id) {
        await recarregarConversa(id)
      }
      aoMudar?.()
    })
    .subscribe()

  return () => supabase.removeChannel(canal)
}

// ---- Funis e etapas (migração 035) ----
//
// Cada funil é um quadro com colunas próprias. O que o resto do sistema
// precisa saber deles passa por aqui: qual é o principal, quais as colunas de
// cada um, e como se chama a etapa em que um negócio está.

export const funisOrdenados = () => ordenarFunis(funis.list())

// Onde entram os contatos novos do WhatsApp: o marcado como principal, ou o
// primeiro da lista. A mesma regra de `funil_principal()` no banco.
export const funilPrincipal = () => escolherPrincipal(funis.list())

export const etapasDoFunil = (funilId) =>
  ordenarEtapas(funilEtapas.list().filter((e) => e.funilId === funilId))

export const etapasAbertasDoFunil = (funilId) => etapasDoFunil(funilId).filter((e) => e.tipo === 'aberta')

export const primeiraEtapaDoFunil = (funilId) => etapasAbertasDoFunil(funilId)[0]?.chave ?? ''

// A etapa em que o negócio está — a linha de `funil_etapas`, com o nome atual.
export function etapaDoNegocio(oportunidade) {
  if (!oportunidade) return null
  return funilEtapas.list().find((e) => e.funilId === oportunidade.funilId && e.chave === oportunidade.etapa) ?? null
}

export function nomeDaEtapa(funilId, chave) {
  const etapa = funilEtapas.list().find((e) => e.funilId === funilId && e.chave === chave)
  if (etapa) return etapa.nome
  return chave === 'ganho' ? 'Ganho' : chave === 'perdido' ? 'Perdido' : chave || ''
}

// "Vendas · Proposta enviada" — o jeito de dizer onde um negócio está.
// Com um funil só, o nome dele seria ruído: fica só a etapa.
export function rotuloDoNegocio(oportunidade, { sempreComFunil = false } = {}) {
  if (!oportunidade) return ''
  const etapa = nomeDaEtapa(oportunidade.funilId, oportunidade.etapa)
  const funil = funis.get(oportunidade.funilId)
  if (!funil || (!sempreComFunil && funis.list().length < 2)) return etapa
  return `${funil.nome} · ${etapa}`
}

// O que a etiqueta precisa para se desenhar: nome do funil, da etapa e a cor.
export function rotularNegocio(oportunidade) {
  const funil = funis.get(oportunidade?.funilId)
  if (!funil) return null
  return {
    funilId: funil.id,
    funil: funil.nome,
    etapa: nomeDaEtapa(funil.id, oportunidade.etapa),
    cor: funil.cor,
    hex: hexDaCor(funil.cor),
  }
}

// Os negócios de um contato do WhatsApp: os do cliente (se houver cadastro) e
// os que nasceram da própria conversa (o lead, que ainda não tem cliente).
export function negociosDaConversa(conversa) {
  if (!conversa) return []
  return oportunidades.list().filter((o) =>
    (conversa.id && o.conversaId === conversa.id) || (conversa.clienteId && o.clienteId === conversa.clienteId))
}

// As etiquetas "Funil · Etapa" da lista de conversas. A regra (aberto primeiro,
// senão o último, repetidas viram uma) mora em lib/funis.js, com teste.
export const etiquetasDaConversa = (conversa) => etiquetasDosNegocios(negociosDaConversa(conversa), rotularNegocio)

// Todos os funis com as etapas de cada um — a lista agrupada da página do
// negócio, que deixa passar um cliente de "Vendas" para "Pós-venda".
// `primeiro` põe o funil do negócio no topo: é o mais provável de ser usado.
export function gruposDeEtapas({ soAbertas = false, primeiro = '' } = {}) {
  const lista = funisOrdenados()
  if (primeiro) lista.sort((a, b) => (a.id === primeiro ? -1 : b.id === primeiro ? 1 : 0))
  return lista.map((funil) => ({
    funil,
    etapas: soAbertas ? etapasAbertasDoFunil(funil.id) : etapasDoFunil(funil.id),
  }))
}

export const negociosDoFunil = (funilId) => oportunidades.list().filter((o) => o.funilId === funilId)
export const negociosDaEtapa = (funilId, chave) =>
  oportunidades.list().filter((o) => o.funilId === funilId && o.etapa === chave)

// O que mudou no banco por uma função (remover etapa/funil, criar funil) não
// volta na resposta: rebusca o que mudou para a tela ver o mundo novo. Os
// negócios só quando algum deles mudou de lugar — rebuscar centenas de cartões
// para criar um funil vazio deixava a tela "Criando…" por segundos.
const recarregarFunis = (comNegocios = false) =>
  recarregarTabelas(comNegocios ? ['funis', 'funil_etapas', 'oportunidades'] : ['funis', 'funil_etapas'])

// Erro do RLS em português: só a gestão mexe nos funis.
function explicarPermissaoDoFunil(erro) {
  const texto = String(erro?.message || erro || '')
  if (/row-level security|permission denied/i.test(texto)) {
    throw new Error('Só a gestão pode mudar os funis e as etapas.')
  }
  throw erro
}

export async function criarFunil(nome) {
  const limpo = String(nome || '').trim()
  if (!limpo) throw new Error('Dê um nome ao funil.')
  const { data, error } = await supabase.rpc('criar_funil', { p_nome: limpo })
  if (error) explicarPermissaoDoFunil(error)
  await recarregarFunis()
  return data ? paraApp(data) : null
}

export async function salvarFunil(id, { nome, cor }) {
  const dados = {}
  if (nome !== undefined) {
    dados.nome = String(nome || '').trim()
    if (!dados.nome) throw new Error('O funil precisa de um nome.')
  }
  if (cor !== undefined) {
    if (!PALETA_FUNIS[cor]) throw new Error('Escolha uma cor da paleta.')
    dados.cor = cor
  }
  return funis.update(id, dados).catch(explicarPermissaoDoFunil)
}

export async function definirFunilPrincipal(id) {
  const { error } = await supabase.rpc('definir_funil_principal', { p_funil: id })
  if (error) explicarPermissaoDoFunil(error)
  await recarregarTabelas(['funis'])
}

// Remove o funil. Com negócios dentro, `destinoId` (levar para outro funil —
// cada um para a etapa equivalente) ou `apagar` (saem junto).
export async function removerFunil(id, { destinoId = null, apagar = false } = {}) {
  if (funis.list().length <= 1) throw new Error('O último funil não pode ser removido.')
  const tinhaNegocios = negociosDoFunil(id).length > 0
  const { error } = await supabase.rpc('remover_funil', {
    p_funil: id, p_destino: destinoId || null, p_apagar: !!apagar,
  })
  if (error) explicarPermissaoDoFunil(error)
  await recarregarFunis(tinhaNegocios)
}

// Etapa nova entra no fim das abertas — antes de Ganho e Perdido.
export async function adicionarEtapa(funilId, nome) {
  const limpo = String(nome || '').trim()
  if (!limpo) throw new Error('Dê um nome à etapa.')
  const abertas = etapasAbertasDoFunil(funilId)
  if (abertas.length >= LIMITE_ETAPAS_ABERTAS) {
    throw new Error(`Um funil pode ter no máximo ${LIMITE_ETAPAS_ABERTAS} etapas abertas.`)
  }
  const ordem = abertas.reduce((maior, e) => Math.max(maior, Number(e.ordem || 0)), 0) + 1
  return funilEtapas.create({ funilId, nome: limpo, tipo: 'aberta', ordem }).catch(explicarPermissaoDoFunil)
}

export async function renomearEtapa(id, nome) {
  const limpo = String(nome || '').trim()
  if (!limpo) throw new Error('A etapa precisa de um nome.')
  return funilEtapas.update(id, { nome: limpo }).catch(explicarPermissaoDoFunil)
}

// Troca a etapa de lugar com a vizinha (-1 = esquerda, +1 = direita). Só entre
// as abertas: Ganho e Perdido ficam sempre no fim.
export async function moverEtapa(id, direcao) {
  const etapa = funilEtapas.get(id)
  if (!etapa || etapa.tipo !== 'aberta') return
  const abertas = etapasAbertasDoFunil(etapa.funilId)
  const i = abertas.findIndex((e) => e.id === id)
  const vizinha = abertas[i + direcao]
  if (!vizinha) return
  // Renumera a fila inteira com as duas trocadas: ordens repetidas não teriam
  // o que trocar, e renumerar só grava as linhas que mudaram de fato.
  const nova = [...abertas]
  nova[i] = vizinha
  nova[i + direcao] = etapa
  for (const [posicao, e] of nova.entries()) {
    if (Number(e.ordem) !== posicao + 1) {
      await funilEtapas.update(e.id, { ordem: posicao + 1 }).catch(explicarPermissaoDoFunil)
    }
  }
}

// Remove uma etapa aberta. Os negócios dela vão para `destinoId` (outra etapa
// aberta do mesmo funil), e o histórico de cada um diz "etapa removida".
export async function removerEtapa(id, destinoId = null) {
  const etapa = funilEtapas.get(id)
  const tinhaNegocios = !!etapa && negociosDaEtapa(etapa.funilId, etapa.chave).length > 0
  const { error } = await supabase.rpc('remover_etapa', { p_etapa: id, p_destino: destinoId || null })
  if (error) explicarPermissaoDoFunil(error)
  await recarregarFunis(tinhaNegocios)
}

// O histórico de um negócio — de onde veio, para onde foi, por quê. Fora do
// cache de propósito: só a página do negócio olha para ele.
export async function historicoDoNegocio(oportunidadeId) {
  if (!oportunidadeId) return []
  const { data, error } = await supabase
    .from('oportunidade_historico')
    .select('*')
    .eq('oportunidade_id', oportunidadeId)
    .order('feito_em', { ascending: false })
  if (error) throw error
  return data.map(paraApp)
}

// O que muda nos negócios e nos funis em OUTRO lugar — outro computador
// arrastando o cartão, o webhook abrindo um lead — chega por aqui, e as
// etiquetas da lista de conversas se atualizam sem F5.
//
// A linha nova vem inteira no evento: basta trocá-la no cache, sem ir ao banco.
const TABELAS_DO_CRM = ['oportunidades', 'funis', 'funil_etapas']

export function assinarCrm(aoMudar) {
  let canal = supabase.channel(`crm-${crypto.randomUUID()}`)
  for (const tabela of TABELAS_DO_CRM) {
    canal = canal.on('postgres_changes', { event: '*', schema: 'public', table: tabela }, (evento) => {
      if (evento.eventType === 'DELETE') {
        const id = evento.old?.id
        if (id) cache[tabela] = cache[tabela].filter((i) => i.id !== id)
      } else if (evento.new?.id) {
        const item = paraApp(evento.new)
        const existe = cache[tabela].some((i) => i.id === item.id)
        cache[tabela] = existe
          ? cache[tabela].map((i) => (i.id === item.id ? { ...i, ...item } : i))
          : [...cache[tabela], item]
      }
      avisarMudanca()
      aoMudar?.()
    })
  }
  canal.subscribe()
  return () => supabase.removeChannel(canal)
}

// ---- Funil (oportunidades) ----

// Espaço entre cartões vizinhos. Cartão novo entra no fim da coluna com
// `ultima + PASSO_ORDEM`; mover calcula a média entre os vizinhos. Assim um
// arrasto grava UMA linha, e não a coluna inteira renumerada.
const PASSO_ORDEM = 1000

const porOrdem = (a, b) => Number(a.ordem || 0) - Number(b.ordem || 0)

// Os cartões de uma etapa de um funil, na ordem em que aparecem na coluna.
export function oportunidadesDaEtapa(funilId, etapa) {
  return negociosDaEtapa(funilId, etapa).sort(porOrdem)
}

// O quadro de um funil. As etapas fechadas mostram só o passado recente:
// manter "ganho" e "perdido" inteiros faria a coluna crescer para sempre e
// esconder o que ainda dá para trabalhar.
export function oportunidadesPorEtapa(funilId, diasDeFechadas = 30) {
  const limite = somarDias(hojeISO(), -diasDeFechadas)
  const quadro = {}
  for (const { chave } of etapasDoFunil(funilId)) {
    const cartoes = oportunidadesDaEtapa(funilId, chave)
    quadro[chave] = etapaFechada(chave)
      ? cartoes.filter((o) => !o.fechadaEm || o.fechadaEm >= limite)
      : cartoes
  }
  return quadro
}

export function oportunidadesDoCliente(clienteId) {
  if (!clienteId) return []
  return oportunidades
    .list()
    .filter((o) => o.clienteId === clienteId)
    .sort((a, b) => String(b.criadoEm || '').localeCompare(String(a.criadoEm || '')))
}

// Contagem e dinheiro em jogo por etapa de um funil, para o cabeçalho das colunas.
export function resumoDoFunil(funilId) {
  const quadro = oportunidadesPorEtapa(funilId)
  const resumo = {}
  for (const [etapa, cartoes] of Object.entries(quadro)) {
    resumo[etapa] = {
      quantidade: cartoes.length,
      valor: cartoes.reduce((soma, o) => soma + Number(o.valorEstimado || 0), 0),
    }
  }
  return resumo
}

// As negociações abertas — de um funil, ou de todos (o número do dashboard).
export function resumoDasAbertas(funilId = null) {
  const abertas = oportunidades.list().filter((o) => negocioAberto(o) && (!funilId || o.funilId === funilId))
  return {
    quantidade: abertas.length,
    valor: abertas.reduce((soma, o) => soma + Number(o.valorEstimado || 0), 0),
  }
}

// Negociações abertas paradas há mais de `dias` — o número que importa no
// dashboard. Uma oportunidade esquecida não avisa que foi esquecida.
export function oportunidadesParadas(dias = 7) {
  const limite = somarDias(hojeISO(), -dias)
  return oportunidades
    .list()
    .filter(negocioAberto)
    .filter((o) => String(o.atualizadoEm || o.criadoEm || '').slice(0, 10) < limite)
    .sort((a, b) => String(a.atualizadoEm || '').localeCompare(String(b.atualizadoEm || '')))
}

function tituloPadraoDaOportunidade(dados) {
  const produto = dados.produtoId ? produtos.get(dados.produtoId) : null
  if (produto) return produto.nome
  const cliente = dados.clienteId ? clientes.get(dados.clienteId) : null
  return cliente ? `Negociação — ${cliente.nome}` : 'Nova negociação'
}

// O fim da fila de uma coluna: onde entra quem chega.
function fimDaColuna(funilId, etapa, semId = null) {
  const coluna = oportunidadesDaEtapa(funilId, etapa).filter((o) => o.id !== semId)
  const ultima = coluna[coluna.length - 1]
  return ultima ? Number(ultima.ordem || 0) + PASSO_ORDEM : PASSO_ORDEM
}

export async function salvarOportunidade(form) {
  const anterior = form.id ? oportunidades.get(form.id) : null
  // Sem funil escolhido, o principal; etapa que não existe no funil (ou
  // nenhuma), a primeira aberta dele.
  const funilId = form.funilId || anterior?.funilId || funilPrincipal()?.id || ''
  const existe = etapasDoFunil(funilId).some((e) => e.chave === form.etapa)
  const etapa = existe ? form.etapa : primeiraEtapaDoFunil(funilId)
  const dados = {
    ...form,
    funilId,
    etapa,
    titulo: String(form.titulo || '').trim() || tituloPadraoDaOportunidade(form),
    valorEstimado: Number(form.valorEstimado || 0),
    responsavel: form.responsavel || usuarioAtual(),
    criadoPor: form.criadoPor || usuarioAtual(),
  }

  // Cartão novo — ou que mudou de coluna pela página do negócio — entra no fim
  // da coluna: quem acabou de chegar não fura a fila do que já estava ali.
  const mudouDeColuna = anterior && (anterior.funilId !== funilId || anterior.etapa !== etapa)
  if (!form.id || mudouDeColuna) dados.ordem = fimDaColuna(funilId, etapa, form.id)

  // Negócio fechado que volta para uma etapa aberta pela página do negócio é
  // uma reabertura: a data de fechamento e o motivo da perda deixam de valer,
  // como em reabrirOportunidade. A venda vinculada fica — ela existiu.
  if (anterior && etapaFechada(anterior.etapa) && !etapaFechada(etapa)) {
    dados.fechadaEm = ''
    dados.motivoPerda = ''
  }

  return form.id ? oportunidades.update(form.id, dados) : oportunidades.create(dados)
}

// Move o cartão para `etapa` (do funil `funilId`; sem ele, do mesmo funil), na
// posição `indice` daquela coluna.
//
// A nova ordem é a média entre os vizinhos de destino. Com numeric(20,10) dá
// para dividir o intervalo dezenas de vezes antes de faltar precisão, e uma
// coluna reordenada à mão tantas vezes assim é hipótese de laboratório.
export async function moverOportunidade(id, etapa, indice, funilId = null) {
  const cartao = oportunidades.get(id)
  if (!cartao) return null
  const destino = funilId || cartao.funilId

  const coluna = oportunidadesDaEtapa(destino, etapa).filter((o) => o.id !== id)
  const posicao = Math.max(0, Math.min(indice ?? coluna.length, coluna.length))
  const anterior = coluna[posicao - 1]
  const proximo = coluna[posicao]

  let ordem
  if (!anterior && !proximo) ordem = PASSO_ORDEM
  else if (!anterior) ordem = Number(proximo.ordem || PASSO_ORDEM) / 2
  else if (!proximo) ordem = Number(anterior.ordem || 0) + PASSO_ORDEM
  else ordem = (Number(anterior.ordem || 0) + Number(proximo.ordem || 0)) / 2

  return oportunidades.update(id, { funilId: destino, etapa, ordem })
}

// O canal da negociação e o canal da venda são vocabulários diferentes (a venda
// só conhece quatro). Traduz em vez de deixar o CHECK do banco recusar a venda.
function canalDaVenda(canal) {
  if (['loja', 'whatsapp', 'telefone'].includes(canal)) return canal
  return canal ? 'externo' : ''
}

// Abre a venda a partir da negociação, já com cliente, produto e valor.
//
// Nasce como PROPOSTA de propósito: proposta não vira dinheiro no caixa (ver
// salvarVenda), então ganhar o funil nunca lança receita sozinho. Quem confirma
// a venda — e com isso gera parcelas e agenda a instalação — continua sendo
// você, na tela de Vendas.
export async function criarVendaDaOportunidade(oportunidade) {
  const produto = oportunidade.produtoId ? produtos.get(oportunidade.produtoId) : null
  const valor = Number(oportunidade.valorEstimado || 0) || Number(produto?.valor || 0)

  const itens = produto
    ? [{
        produtoId: produto.id,
        descricao: produto.nome,
        quantidade: 1,
        valorUnitario: valor,
        desconto: 0,
      }]
    : []

  return salvarVenda(
    {
      clienteId: oportunidade.clienteId,
      data: hojeISO(),
      tipo: 'venda',
      canal: canalDaVenda(oportunidade.canal),
      status: 'proposta',
      validadeDias: 15,
      formaPagamento: 'pix',
      condicao: 'a_vista',
      parcelas: 1,
      desconto: 0,
      frete: 0,
      entrada: 0,
      observacoes: oportunidade.observacoes || '',
      oportunidadeId: oportunidade.id,
      origemAtividadeId: oportunidade.origemAtividadeId || '',
    },
    itens,
  )
}

// Fecha a negociação como ganha. `criarVenda` abre a proposta correspondente e
// guarda o vínculo nos dois sentidos.
export async function ganharOportunidade(id, { criarVenda = false, funilId = null } = {}) {
  const cartao = oportunidades.get(id)
  if (!cartao) return null

  let venda = null
  if (criarVenda && !cartao.vendaId) venda = await criarVendaDaOportunidade(cartao)

  const destino = funilId || cartao.funilId
  return oportunidades.update(id, {
    funilId: destino,
    etapa: 'ganho',
    ordem: fimDaColuna(destino, 'ganho', id),
    fechadaEm: hojeISO(),
    motivoPerda: '',
    vendaId: venda?.id || cartao.vendaId || '',
  })
}

// Fecha como perdida. O motivo é obrigatório pela mesma razão que o resultado
// "retornar" exige data de volta: o registro só serve se disser alguma coisa.
export async function perderOportunidade(id, { motivo, observacoes, funilId = null } = {}) {
  if (!motivo) {
    throw new Error(
      'Escolha o motivo da perda: negociação perdida sem motivo não vira ' +
      'aprendizado nenhum no fim do mês.',
    )
  }
  const cartao = oportunidades.get(id)
  if (!cartao) return null

  const destino = funilId || cartao.funilId
  return oportunidades.update(id, {
    funilId: destino,
    etapa: 'perdido',
    ordem: fimDaColuna(destino, 'perdido', id),
    fechadaEm: hojeISO(),
    motivoPerda: motivo,
    observacoes: observacoes ?? cartao.observacoes,
  })
}

// Volta uma negociação fechada para o fluxo. A venda já criada continua
// vinculada — ela existe de fato, e apagar o rastro seria mentir.
export async function reabrirOportunidade(id, etapa = '', funilId = null) {
  const cartao = oportunidades.get(id)
  const destino = funilId || cartao?.funilId
  const chave = etapa || primeiraEtapaDoFunil(destino)
  return oportunidades.update(id, { funilId: destino, etapa: chave, fechadaEm: '', motivoPerda: '' })
}

export async function excluirOportunidade(id) {
  await oportunidades.remove(id)
}

// ---- Leads ----
//
// Um LEAD é uma oportunidade sem cliente: alguém escreveu no WhatsApp, o número
// não está no cadastro, e o sistema abriu a negociação sozinho (ver a Edge
// Function `wa-webhook` e a migração 011).
//
// A escolha de fundo: não criar cliente automático. `clientes` alimenta venda,
// financeiro, agenda e os documentos — enchê-lo de engano e propaganda estraga
// tudo isso. O cadastro nasce quando VOCÊ decide que aquela pessoa é cliente.

export const ehLead = (oportunidade) => !!oportunidade && !oportunidade.clienteId

// Quem é a pessoa do cartão, seja ela cliente ou lead.
export function contatoDaOportunidade(oportunidade) {
  if (!oportunidade) return null
  const cliente = oportunidade.clienteId ? clientes.get(oportunidade.clienteId) : null
  if (cliente) {
    return { nome: cliente.nome, telefone: cliente.telefone, cliente, lead: false }
  }
  return {
    nome: oportunidade.contatoNome || 'Contato sem nome',
    telefone: formatarE164(oportunidade.contatoTelefone) || oportunidade.contatoTelefone || '',
    cliente: null,
    lead: true,
  }
}

// A conversa de WhatsApp de uma oportunidade — pelo vínculo direto (lead) ou
// pelo cliente (negociação normal).
export function conversaDaOportunidade(oportunidade) {
  if (!oportunidade) return null
  if (oportunidade.conversaId) return conversas.get(oportunidade.conversaId) ?? null
  return conversaDoCliente(oportunidade.clienteId)
}

export function naoLidasDaOportunidade(oportunidade) {
  if (!oportunidade) return 0
  if (oportunidade.clienteId) return naoLidasDoCliente(oportunidade.clienteId)
  return naoLidasDaConversa(oportunidade.conversaId)
}

// Promove o lead a cliente: cria o cadastro, e liga a ele a negociação e a
// conversa. É o momento em que a pessoa deixa de ser "um número que escreveu" e
// passa a existir no sistema — por isso é uma decisão sua, com um clique, e não
// um efeito colateral de ter recebido mensagem.
export async function converterLeadEmCliente(oportunidadeId, dadosDoCliente = {}) {
  const oportunidade = oportunidades.get(oportunidadeId)
  if (!oportunidade) throw new Error('negociação não encontrada')
  if (oportunidade.clienteId) return clientes.get(oportunidade.clienteId)

  const nome = String(dadosDoCliente.nome || oportunidade.contatoNome || '').trim()
  if (!nome) throw new Error('dê um nome ao cliente antes de converter')

  const cliente = await clientes.create({
    ...dadosDoCliente,
    nome,
    telefone: dadosDoCliente.telefone || formatarE164(oportunidade.contatoTelefone),
    criadoPor: usuarioAtual(),
  })

  await oportunidades.update(oportunidadeId, {
    clienteId: cliente.id,
    titulo: oportunidade.titulo?.includes('(WhatsApp)') ? nome : oportunidade.titulo,
  })

  // A conversa também passa a ter dono: a partir daqui ela aparece na ficha do
  // cliente e para de ser mostrada como "sem cadastro".
  if (oportunidade.conversaId) {
    await conversas.update(oportunidade.conversaId, { clienteId: cliente.id })
  }

  return cliente
}

// ---- Lançamentos (caixa) ----

// Marca um lançamento como recebido/pago. Reflete no agendamento de origem para
// o rótulo "Pago / A receber" da tela de agendamentos continuar coerente.
export async function darBaixa(lancamentoId, dataPagamento) {
  const lancamento = await lancamentos.update(lancamentoId, {
    status: 'realizado',
    dataPagamento: dataPagamento || hojeISO(),
  })
  await refletirPagamentoNoAgendamento(lancamento)
  return lancamento
}

// Desfaz a baixa (voltou a ser previsto).
export async function estornarLancamento(lancamentoId) {
  const lancamento = await lancamentos.update(lancamentoId, {
    status: 'previsto',
    dataPagamento: '',
  })
  await refletirPagamentoNoAgendamento(lancamento)
  return lancamento
}

async function refletirPagamentoNoAgendamento(lancamento) {
  if (!lancamento?.agendamentoId || !agendamentos.get(lancamento.agendamentoId)) return
  const doAgendamento = lancamentos.list().filter((l) => l.agendamentoId === lancamento.agendamentoId)
  const tudoPago = doAgendamento.length > 0 && doAgendamento.every((l) => l.status === 'realizado')
  await agendamentos.update(lancamento.agendamentoId, {
    statusPagamento: tudoPago ? 'pago' : 'pendente',
  })
}

// Lançamento avulso (conta a pagar, despesa, entrada manual).
export async function salvarLancamento(form) {
  const folha = form.tipo === 'saida' && daFolha(form.categoria) && form.funcionarioId
  const dados = {
    ...form,
    valor: Number(form.valor || 0),
    parcela: Number(form.parcela || 1),
    parcelas: Number(form.parcelas || 1),
    origem: form.origem || 'manual',
    // Fora da folha, funcionário e competência não significam nada: limpar aqui
    // é o que impede um vale virar "aluguel do Fulano" se a categoria mudar
    // depois — e é o que mantém a conta salário somando só o que é dela.
    funcionarioId: folha ? form.funcionarioId : '',
    // Sem competência escolhida, a folha é a do mês do vencimento.
    competencia: folha ? (form.competencia || competenciaDe(form)) : '',
  }
  const salvo = form.id ? await lancamentos.update(form.id, dados) : await lancamentos.create(dados)
  // Editar a situação à mão é o mesmo que dar baixa: o agendamento de origem
  // precisa saber, senão o rótulo "Pago / A receber" fica mentindo lá.
  await refletirPagamentoNoAgendamento(salvo)
  return salvo
}

// Uma conta que se repete: aluguel todo mês, uma compra parcelada em 20x.
//
// Vira N lançamentos independentes, um por vencimento, e não um lançamento
// "recorrente" com regra própria: assim cada parcela recebe baixa, edição e
// exclusão sozinha, e todo o resto do financeiro (fluxo de caixa, relatório do
// mês, vencidos) continua funcionando sem saber que a recorrência existe.
//
// `dividir` diz o que o valor digitado significa: o total a repartir entre as
// parcelas (R$ 2.000 em 20x = R$ 100 cada) ou o valor de CADA uma (aluguel de
// R$ 2.000 por 20 meses). A divisão é em centavos, então a soma das parcelas
// bate exatamente com o total.
//
// `jaPagas` é para a dívida que já estava correndo antes de entrar no sistema:
// um 20x na 6ª parcela é `repeticoes: 20, jaPagas: 5`, e o vencimento informado
// continua sendo o da PRIMEIRA parcela — é dele que sai o calendário inteiro,
// inclusive o das que faltam. `lancarPagas` decide o que fazer com as antigas:
// gravá-las como realizadas (o histórico entra no caixa, e os relatórios dos
// meses passados mudam) ou simplesmente não criá-las, deixando no sistema só o
// que ainda se deve — com a numeração 6/20 preservada nos dois casos.
export async function salvarLancamentosRepetidos(form, {
  repeticoes = 1, dividir = false, jaPagas = 0, lancarPagas = false,
} = {}) {
  const n = Math.max(1, Number(repeticoes || 1))
  const pagas = Math.min(Math.max(0, Number(jaPagas || 0)), n - 1)
  if (n === 1) return [await salvarLancamento(form)]

  const totalCent = Math.round(Number(form.valor || 0) * 100)
  const valores = dividir
    ? dividirCentavos(totalCent, n)
    : Array.from({ length: n }, () => totalCent)

  const salvos = []
  for (let i = 0; i < n; i++) {
    if (i < pagas && !lancarPagas) continue
    const vencimento = form.vencimento ? somarMeses(form.vencimento, i) : ''
    // A folha anda junto: repetir o salário por 12 meses são 12 competências,
    // uma por mês, e não doze pagamentos do mesmo mês.
    const competencia = form.competencia ? somarMesesNoMes(form.competencia, i) : ''
    // As já pagas nascem quitadas na data em que venceram — é a única data que
    // o sistema tem para elas, e é a que põe cada uma no mês certo do caixa.
    const quitada = i < pagas
    salvos.push(await salvarLancamento({
      ...form,
      id: undefined,
      descricao: [form.descricao, `(${i + 1}/${n})`].filter(Boolean).join(' '),
      valor: valores[i] / 100,
      vencimento,
      competencia,
      // Só a primeira em aberto pode herdar o "já pago" digitado no formulário;
      // as seguintes ainda vão vencer.
      status: quitada ? 'realizado' : (i === pagas ? form.status : 'previsto'),
      dataPagamento: quitada
        ? (vencimento || form.dataPagamento || '')
        : (i === pagas ? form.dataPagamento : ''),
      parcela: i + 1,
      parcelas: n,
    }))
  }
  return salvos
}

export async function excluirLancamento(id) {
  await lancamentos.remove(id)
}

// ---- Folha de pagamento (conta salário) ----

// Cadastro do funcionário. O salário é editável a qualquer momento e vale
// daqui para a frente: o aumento aparece na folha do mês em que for digitado,
// e os meses já fechados continuam contando pelos LANÇAMENTOS daquele mês, que
// não mudam. É por isso que a folha guarda o que foi lançado, e não uma cópia
// do salário em cada mês.
export async function salvarFuncionario(form) {
  const dados = {
    ...form,
    salario: Number(form.salario || 0),
    diaPagamento: form.diaPagamento === '' || form.diaPagamento == null
      ? ''
      : Math.min(31, Math.max(1, Number(form.diaPagamento))),
    ativo: form.ativo !== false,
    criadoPor: form.criadoPor || usuarioAtual(),
  }
  return form.id ? funcionarios.update(form.id, dados) : funcionarios.create(dados)
}

// Tudo que já foi lançado no nome de um funcionário, em qualquer competência.
export function lancamentosDoFuncionario(funcionarioId) {
  return lancamentos.list().filter((l) => l.funcionarioId === funcionarioId)
}

// Apagar um funcionário NÃO apaga dinheiro: o banco só desliga o vínculo
// (on delete set null). Como isso deixaria vales órfãos no caixa, quem já tem
// lançamento se DESLIGA (ativo = false) em vez de sumir — continua no histórico
// e nos relatórios dos meses em que trabalhou, e some da folha do mês.
export async function excluirFuncionario(id) {
  if (lancamentosDoFuncionario(id).length > 0) {
    return funcionarios.update(id, { ativo: false })
  }
  await funcionarios.remove(id)
  return null
}

// A folha de um mês ('AAAA-MM'), lendo do cache. `incluirInativos` traz também
// os desligados — útil ao olhar um mês passado, em que eles ainda trabalhavam.
export function folhaDaCompetencia(competencia, { incluirInativos = false } = {}) {
  const lista = funcionarios
    .list()
    .filter((f) => incluirInativos || f.ativo !== false)
    .sort((a, b) => String(a.nome || '').localeCompare(String(b.nome || ''), 'pt-BR'))
  return folhaDoMes(lista, lancamentos.list(), competencia)
}

// O lançamento de um vale (ou do salário do mês) já preenchido a partir da
// conta do funcionário. Devolve o FORM — quem grava é a tela, pelo mesmo
// salvarLancamento de qualquer outra conta a pagar: um vale não é uma espécie
// diferente de lançamento, é uma saída com dono e competência.
export function lancamentoDaFolha(funcionario, competencia, { tipo = 'vale', valor = '' } = {}) {
  const vale = tipo === 'vale'
  // Salário vence no dia combinado do próprio mês (ver vencimentoDoSalario);
  // vale vence hoje, porque é dinheiro que sai na hora em que se pede.
  const vencimento = vale ? hojeISO() : vencimentoDoSalario(funcionario, competencia)

  return {
    tipo: 'saida',
    status: 'previsto',
    categoria: vale ? CATEGORIA_VALE : CATEGORIA_SALARIO,
    descricao: vale
      ? `Vale — ${funcionario?.nome || ''}`.trim()
      : `Salário ${competencia} — ${funcionario?.nome || ''}`.trim(),
    valor: valor === '' ? '' : String(valor),
    vencimento,
    dataPagamento: '',
    formaPagamento: 'pix',
    clienteId: '',
    funcionarioId: funcionario?.id || '',
    competencia,
    observacoes: '',
    parcela: 1,
    parcelas: 1,
    origem: 'manual',
  }
}

// ---- Quantidade de cada produto do serviço (migração 025) ----
//
// Trocar quatro refis na mesma visita é UMA linha com quantidade 4, não quatro
// linhas iguais. O mapa guarda só o que foge do padrão de um: produto ausente
// do mapa vale 1, que é como todo serviço anterior à migração se comporta.
export function quantidadeDoProduto(agendamento, produtoId) {
  const n = Number(agendamento?.produtoQuantidades?.[produtoId])
  return Number.isFinite(n) && n > 0 ? n : 1
}

// Os produtos de um serviço, com a quantidade de cada: [{ produto, quantidade }].
export function produtosDoAgendamento(agendamento) {
  const ids = agendamento?.produtoIds?.length
    ? agendamento.produtoIds
    : (agendamento?.produtoId ? [agendamento.produtoId] : [])
  return ids
    .map((id) => ({ produto: produtos.get(id), quantidade: quantidadeDoProduto(agendamento, id) }))
    .filter((linha) => linha.produto)
}

// O mapa gravado: só os produtos que ainda estão no serviço, e só as
// quantidades diferentes de 1 — o padrão não precisa ocupar espaço no banco.
function normalizarQuantidades(produtoIds, quantidades) {
  const mapa = {}
  for (const id of produtoIds) {
    const n = Number(quantidades?.[id])
    if (Number.isFinite(n) && n > 1) mapa[id] = n
  }
  return mapa
}

// Salva um agendamento e mantém o financeiro vinculado em sincronia.
// Um agendamento com valor > 0 gera lançamentos a receber; cancelar ou zerar o
// valor os remove.
export async function salvarAgendamento(form) {
  // produtoIds é a fonte de verdade (lista); produtoId espelha o 1º, para o
  // financeiro (venda) e a Ordem de Serviço, que trabalham com um produto só.
  const produtoIds = Array.isArray(form.produtoIds)
    ? form.produtoIds.filter(Boolean)
    : (form.produtoId ? [form.produtoId] : [])
  const dados = {
    ...form,
    produtoIds,
    produtoQuantidades: normalizarQuantidades(produtoIds, form.produtoQuantidades),
    produtoId: produtoIds[0] || '',
    valor: Number(form.valor || 0),
    parcelas: Number(form.parcelas || 1),
  }
  // Taxa do cartão (%, migração 021). Só vai para o banco quando o pagamento é
  // no cartão — assim quem ainda não rodou a migração só esbarra nela ao usar.
  if (form.formaPagamento === 'cartao') dados.taxaCartao = taxaDe({ forma: 'cartao', taxa: form.taxaCartao })
  else if ('taxaCartao' in dados) dados.taxaCartao = 0
  const ag = form.id
    ? await agendamentos.update(form.id, dados).catch(explicarColunaFaltante)
    : await agendamentos.create({ ...dados, criadoPor: usuarioAtual(), automatico: false }).catch(explicarColunaFaltante)
  return sincronizarFinanceiro(ag)
}

// Quem marcou o agendamento: { automatico, usuario }, ou null quando não há
// como saber. Os anteriores à migração 023 não têm os campos; os automáticos
// entre eles são reconhecidos pelas marcas que já deixavam (a venda de origem,
// o texto padrão das trocas programadas).
export function autorDoAgendamento(a) {
  if (!a) return null
  if (a.automatico) return { automatico: true, usuario: a.criadoPor || '' }
  if (a.criadoPor) return { automatico: false, usuario: a.criadoPor }
  const obs = a.observacoes || ''
  if (a.vendaOrigemId || obs === 'Troca programada automaticamente.' || obs.startsWith('1ª troca de refil do')) {
    return { automatico: true, usuario: '' }
  }
  return null
}

export function textoAutorDoAgendamento(a) {
  const autor = autorDoAgendamento(a)
  if (!autor) return ''
  if (autor.automatico) {
    return autor.usuario
      ? `Agendado automaticamente (ação de ${autor.usuario})`
      : 'Agendado automaticamente'
  }
  return `Agendado por ${autor.usuario}`
}

// `dataConclusao` permite registrar um serviço feito em outro dia; sem ela,
// vale hoje. É essa data — e não a data em que o serviço estava marcado — que
// inicia a contagem do próximo refil.
export async function mudarStatusAgendamento(id, status, dataConclusao) {
  const extra = status === 'concluido' ? { concluidoEm: dataConclusao || hojeISO() } : {}
  let ag = await agendamentos.update(id, { status, ...extra })
  ag = await sincronizarFinanceiro(ag)
  if (status === 'concluido') await aplicarEfeitosConclusao(ag)
  return ag
}

// Um agendamento com valor vira lançamentos a receber (um por parcela).
// Cancelar ou zerar o valor os remove; baixas já dadas são preservadas pela
// sincronização.
async function sincronizarFinanceiro(ag) {
  // `lancarFinanceiro === false` é a escolha explícita de manter o serviço fora
  // do caixa (cortesia, garantia, retrabalho, acerto por fora). Comparação com
  // !== false e não com truthy: registros anteriores à migração 006 vêm sem o
  // campo e devem continuar lançando.
  const contabiliza =
    ag.lancarFinanceiro !== false && Number(ag.valor) > 0 && !agendamentoEncerrado(ag)

  const plano = contabiliza
    ? planoDeParcelas({
        descricao: TIPOS_AGENDAMENTO[ag.tipo] ?? 'Serviço',
        clienteId: ag.clienteId,
        total: ag.valor,
        parcelas: ag.parcelas,
        primeiroVencimento: ag.data,
        data: ag.data,
        formaPagamento: ag.formaPagamento,
        taxa: ag.taxaCartao,
        origem: 'agendamento',
        categoria: 'servico',
      })
    : []

  // O agendamento tem um único interruptor "Pago / A receber"; quando marcado
  // como pago, todas as parcelas já nascem baixadas.
  if (contabiliza && ag.statusPagamento === 'pago') {
    for (const linha of plano) {
      linha.status = 'realizado'
      linha.dataPagamento = ag.data || hojeISO()
    }
  }

  const gerados = await sincronizarLancamentos({ agendamentoId: ag.id }, plano)
  const primeiro = gerados[0]?.id || ''
  if ((ag.lancamentoId || '') !== primeiro) {
    return agendamentos.update(ag.id, { lancamentoId: primeiro })
  }
  return ag
}

// Os lançamentos irmãos de um lançamento vinculado — as outras parcelas da
// mesma venda ou do mesmo agendamento. A tela usa para dizer, antes de remover,
// exatamente o que vai sair do caixa e o que já foi recebido.
export function lancamentosDaOrigem(lancamento) {
  const chave = lancamento.vendaId ? 'vendaId' : lancamento.agendamentoId ? 'agendamentoId' : ''
  if (!chave) return []
  return lancamentos.list().filter((l) => l[chave] === lancamento[chave])
}

// "Remover do financeiro" a partir da tela do Financeiro.
//
// Não apaga a linha: desliga a chave na ORIGEM. Apagar só o lançamento seria
// inútil, porque a próxima gravação do agendamento/venda o recriaria — a
// sincronia trata a origem como verdade. Desligado lá, a sincronia remove as
// parcelas previstas e destaca as já recebidas como manuais.
export async function removerDoFinanceiro(lancamento) {
  if (lancamento.agendamentoId) {
    const ag = await agendamentos.update(lancamento.agendamentoId, { lancarFinanceiro: false })
    return sincronizarFinanceiro(ag)
  }
  if (lancamento.vendaId) {
    await vendas.update(lancamento.vendaId, { lancarFinanceiro: false })
    return sincronizarLancamentos({ vendaId: lancamento.vendaId }, [])
  }
  // Lançamento manual não tem origem: sai de vez.
  return lancamentos.remove(lancamento.id)
}

// Concluir uma instalação cria o equipamento do cliente; concluir uma troca de
// refil atualiza a data da última troca. Nos dois casos, a PRÓXIMA troca já sai
// agendada — é o ciclo que faz o cliente nunca ficar sem refil.
//
// A contagem parte de `concluidoEm` (quando o serviço aconteceu de verdade) e
// não da data em que ele estava marcado: a vida do filtro começa quando ele é
// instalado, não quando foi agendado.
async function aplicarEfeitosConclusao(ag) {
  const base = ag.concluidoEm || ag.data
  const combinado = Number(ag.intervaloTrocaMeses) || 0
  const ids = ag.produtoIds?.length ? ag.produtoIds : (ag.produtoId ? [ag.produtoId] : [])
  // O aparelho em que o serviço foi feito, quando o serviço diz (migração 026).
  // Vale mais que qualquer palpite pelos produtos: com dois purificadores
  // iguais na casa, "o primeiro compatível" nem sempre é o certo.
  const doServico = ag.equipamentoId ? equipamentos.get(ag.equipamentoId) : null

  for (const pid of ids) {
    const produto = produtos.get(pid)
    if (!produto) continue

    // Manutenção não instala nada: o aparelho dela já está na ficha. Sem este
    // corte, concluir a manutenção de um purificador o "instalava" de novo e
    // reiniciava a contagem do refil a partir do dia do conserto.
    if (produto.tipo === 'aparelho' && ag.tipo !== 'manutencao') {
      const jaTem = doServico?.produtoId === produto.id
        ? doServico
        : equipamentos.list().find((e) => e.clienteId === ag.clienteId && e.produtoId === produto.id)
      let eq = jaTem
      if (!jaTem) {
        eq = await equipamentos.create({
          clienteId: ag.clienteId,
          produtoId: produto.id,
          dataInstalacao: base,
          dataUltimaTroca: '',
          ...(combinado ? { intervaloTrocaMeses: combinado } : {}),
        })
      } else if (combinado && Number(jaTem.intervaloTrocaMeses) !== combinado) {
        await equipamentos.update(jaTem.id, { intervaloTrocaMeses: combinado })
      }
      // A instalação abre o histórico do aparelho que ela pôs na ficha.
      if (eq && !ag.equipamentoId && servicoSabeOEquipamento()) {
        await agendamentos.update(ag.id, { equipamentoId: eq.id })
      }
      const refil = refilDoAparelho(produto)
      const meses = combinado || Number(jaTem?.intervaloTrocaMeses) || 0
      await moverTrocaAberta({ clienteId: ag.clienteId, refil, de: ag.data, para: base, meses })
      await agendarTrocaDeRefil({ clienteId: ag.clienteId, refil, dataBase: base, meses, equipamentoId: eq?.id })
    } else if (produto.tipo === 'refil') {
      // Um refil pode servir vários aparelhos: sem o aparelho no serviço, a
      // troca marca o que ESTE cliente tem — o primeiro compatível da ficha (ou
      // o próprio refil, quando foi ele que entrou na ficha sem aparelho).
      const servidos = [...aparelhosDoRefil(produto).map((a) => a.id), produto.id]
      const eq = doServico && servidos.includes(doServico.produtoId)
        ? doServico
        : equipamentos.list().find((e) => e.clienteId === ag.clienteId && servidos.includes(e.produtoId))
      const meses = combinado || Number(eq?.intervaloTrocaMeses) || 0

      // Troca lançada fora de ordem (a de março registrada depois da de junho)
      // entra no histórico, mas não volta a data da última troca para trás nem
      // agenda a próxima a partir de um dia que já passou.
      const maisRecente = !eq?.dataUltimaTroca || base >= eq.dataUltimaTroca
      if (eq) {
        const baseAnterior = eq.dataUltimaTroca || eq.dataInstalacao
        const mudancas = {
          ...(maisRecente ? { dataUltimaTroca: base } : {}),
          ...(combinado ? { intervaloTrocaMeses: combinado } : {}),
        }
        if (Object.keys(mudancas).length) await equipamentos.update(eq.id, mudancas)
        if (maisRecente) {
          await moverTrocaAberta({
            clienteId: ag.clienteId,
            refil: produto,
            de: baseAnterior,
            para: base,
            mesesAntes: eq.intervaloTrocaMeses,
            meses,
          })
        }
      }
      // A próxima troca é agendada mesmo sem equipamento cadastrado: o que
      // determina o ciclo é o refil e a data em que ele foi trocado.
      if (maisRecente) {
        await agendarTrocaDeRefil({
          clienteId: ag.clienteId,
          refil: produto,
          dataBase: base,
          meses,
          equipamentoId: eq?.id,
        })
      }
    }
  }
}

// A troca em aberto foi calculada a partir de um dia (`de`) que deixou de ser
// o começo do ciclo: a instalação aconteceu noutro dia que o previsto na
// venda, ou o refil foi trocado antes da troca programada chegar. O filtro
// passou a viver a partir de `para`, e a troca acompanha.
//
// Só mexe se a data ainda for exatamente a calculada, ou seja, se ninguém a
// moveu à mão. Uma troca que você adiantou continua onde você pôs.
// `mesesAntes` é o intervalo com que ela foi calculada, quando o desta troca
// mudou (o cliente combinou outro ritmo agora); sem ele, vale o mesmo.
async function moverTrocaAberta({ clienteId, refil, de, para, meses, mesesAntes }) {
  const intervalo = mesesDeTroca(refil, meses)
  const intervaloAntes = mesesDeTroca(refil, mesesAntes ?? meses)
  if (!refil || !intervalo || !intervaloAntes || !de || !para || de === para) return

  const aberta = agendamentos.list().find((a) =>
    a.clienteId === clienteId &&
    a.status === 'agendado' &&
    a.tipo === 'troca_refil' &&
    (a.produtoIds || []).includes(refil.id),
  )
  if (!aberta || aberta.data !== somarMeses(de, intervaloAntes)) return

  await agendamentos.update(aberta.id, { data: somarMeses(para, intervalo) })
}

// A coluna `equipamento_id` (migração 026) existe quando os serviços
// carregados do banco a trazem — vazia vira '', ausente fica undefined. Os
// fluxos automáticos só a gravam quando ela existe: sem isso, deixar de rodar
// a migração travaria o agendamento de toda troca de refil.
function servicoSabeOEquipamento() {
  return agendamentos.list().some((a) => a.equipamentoId !== undefined)
}

// ---- Compatibilidade entre produtos (migração 025) ----
//
// O vínculo é de MÃO DUPLA e de muitos para muitos: a mesma vela serve três
// purificadores, e um purificador aceita dois refis. Cada produto guarda a
// lista do outro lado (compativeisIds), e salvarProduto mantém as duas em dia.
//
// A leitura aceita as duas formas do banco porque o sistema tem de continuar
// funcionando entre o deploy e a migração: a lista nova, quando existe, e o
// aparelhoCompativelId antigo — de qualquer um dos lados — como retaguarda.
function idsCompativeis(produto) {
  if (!produto) return []
  const ids = new Set((produto.compativeisIds || []).filter(Boolean))
  if (produto.aparelhoCompativelId) ids.add(produto.aparelhoCompativelId)
  for (const outro of produtos.list()) {
    if (outro.aparelhoCompativelId === produto.id) ids.add(outro.id)
  }
  ids.delete(produto.id)
  return [...ids]
}

// Os produtos compatíveis com este, na ordem do catálogo.
export function compativeisDe(produto, tipo) {
  const ids = new Set(idsCompativeis(produto))
  return produtos.list().filter((p) => ids.has(p.id) && (!tipo || p.tipo === tipo))
}

// Todos os refis que servem um aparelho, e todos os aparelhos que um refil serve.
export const refisDoAparelho = (aparelho) =>
  (aparelho?.tipo === 'aparelho' ? compativeisDe(aparelho, 'refil') : [])
export const aparelhosDoRefil = (refil) =>
  (refil?.tipo === 'refil' ? compativeisDe(refil, 'aparelho') : [])

// O primeiro de cada lista. O ciclo de troca precisa escolher UM refil para
// agendar a próxima troca, e o primeiro compatível é a escolha previsível —
// era exatamente o que o vínculo único dava antes.
export const refilDoAparelho = (aparelho) => refisDoAparelho(aparelho)[0] ?? null
export const aparelhoDoRefil = (refil) => aparelhosDoRefil(refil)[0] ?? null

// Grava o produto e mantém a compatibilidade simétrica: entrar na lista de A
// põe A na lista de B, e sair de uma tira da outra. Sem isso, "compatível com"
// dependeria de qual dos dois produtos você abriu para editar.
export async function salvarProduto(form) {
  const { compativeisIds, ...campos } = form
  const escolhidos = [...new Set((compativeisIds || []).filter(Boolean))]

  const produto = form.id
    ? await produtos.update(form.id, { ...campos, compativeisIds: escolhidos }).catch(explicarColunaFaltante)
    : await produtos.create({ ...campos, compativeisIds: escolhidos }).catch(explicarColunaFaltante)

  // O outro lado de cada vínculo: quem entrou ganha este produto na lista;
  // quem saiu o perde. Só gravamos quem de fato mudou.
  const antes = new Set(produtos.list().filter((p) => (p.compativeisIds || []).includes(produto.id)).map((p) => p.id))
  const agora = new Set(escolhidos)
  for (const outro of produtos.list()) {
    if (outro.id === produto.id) continue
    const deveTer = agora.has(outro.id)
    if (deveTer === antes.has(outro.id)) continue
    const lista = (outro.compativeisIds || []).filter((id) => id !== produto.id)
    await produtos
      .update(outro.id, { compativeisIds: deveTer ? [...lista, produto.id] : lista })
      .catch(explicarColunaFaltante)
  }

  return produto
}

// De quantos em quantos meses o refil é trocado naquele caso. O intervalo
// combinado com o cliente (na venda, e que dali segue no agendamento e no
// equipamento) vale mais que o cadastrado no refil: o refil diz 6 meses, mas se
// na venda ficou 9, são 9 — nesta troca e em todas as seguintes.
export function mesesDeTroca(refil, combinado) {
  return Number(combinado) > 0 ? Number(combinado) : (Number(refil?.intervaloTrocaMeses) || 0)
}

// Agenda a próxima troca de um refil: `dataBase` + o intervalo (o combinado em
// `meses`, se houver; senão o cadastrado no refil).
//
// Não duplica: se o cliente já tem uma troca EM ABERTO daquele refil, nada é
// criado — assim o agendamento que você adiantou ou remarcou à mão continua
// valendo. Um agendamento cancelado não conta como aberto, então cancelar
// encerra o ciclo (é exatamente o que se espera de um cancelamento).
//
// `equipamentoId` é o aparelho da ficha cujo refil vence; ele vai junto para a
// troca, e é ela que, concluída, marca a troca no aparelho certo.
export async function agendarTrocaDeRefil({ clienteId, refil, dataBase, observacoes, meses, equipamentoId }) {
  const intervalo = mesesDeTroca(refil, meses)
  if (!clienteId || !refil || !intervalo || !dataBase) return null
  const combinado = Number(meses) > 0 ? Number(meses) : 0

  const jaEmAberto = agendamentos.list().some((a) =>
    a.clienteId === clienteId &&
    a.status === 'agendado' &&
    a.tipo === 'troca_refil' &&
    (a.produtoIds || []).includes(refil.id),
  )
  if (jaEmAberto) return null

  return agendamentos.create({
    clienteId,
    data: somarMeses(dataBase, intervalo),
    tipo: 'troca_refil',
    status: 'agendado',
    observacoes: observacoes || 'Troca programada automaticamente.',
    produtoIds: [refil.id],
    produtoId: refil.id,
    // Sem valor de propósito: o serviço ainda não foi feito, e lançar dinheiro
    // aqui encheria o "A receber" de receita que ninguém deve ainda. O valor é
    // preenchido quando a troca for realizada.
    valor: 0,
    formaPagamento: 'pix',
    parcelas: 1,
    statusPagamento: 'pendente',
    // Guardado para a conclusão desta troca agendar a seguinte no mesmo ritmo.
    ...(combinado ? { intervaloTrocaMeses: combinado } : {}),
    ...(equipamentoId && servicoSabeOEquipamento() ? { equipamentoId } : {}),
    criadoPor: usuarioAtual(),
    automatico: true,
  }).catch(explicarColunaFaltante)
}

// Mantida para quem chama a partir de um equipamento (ex.: cadastro rápido de
// venda na ficha do cliente).
export async function agendarProximaTroca(equipamento) {
  return agendarTrocaDeRefil({
    clienteId: equipamento?.clienteId,
    refil: refilDoEquipamento(equipamento),
    dataBase: equipamento?.dataUltimaTroca || equipamento?.dataInstalacao,
    meses: equipamento?.intervaloTrocaMeses,
    equipamentoId: equipamento?.id,
  })
}

// Os tipos de serviço que se registram no histórico de um aparelho depois de
// feitos. Instalação fica de fora: ela é o próprio cadastro na ficha.
export const SERVICOS_DO_EQUIPAMENTO = {
  troca_refil: TIPOS_AGENDAMENTO.troca_refil,
  manutencao: TIPOS_AGENDAMENTO.manutencao,
}

// Registra no histórico de um aparelho uma troca de refil ou manutenção que JÁ
// aconteceu — típico do aparelho cadastrado sem venda, cuja vida começou antes
// do sistema.
//
// Entra como serviço concluído, e não numa tabela própria do aparelho, por um
// motivo: a conclusão já sabe o que uma troca faz (marca a última troca, move
// a troca programada, agenda a seguinte). Uma tabela à parte teria de repetir
// essa regra, e as duas cópias acabariam discordando. De quebra, o registro
// aparece em Serviços, na linha do tempo e pode gerar a Ordem de Serviço.
//
// O valor é opcional. Sem ele, nada vai para o caixa; com ele, entra como
// qualquer serviço — pago ou a receber.
export async function registrarServicoDoEquipamento(equipamento, {
  tipo, data, valor, formaPagamento, statusPagamento, observacoes,
} = {}) {
  if (!equipamento) throw new Error('Equipamento não encontrado.')
  if (!SERVICOS_DO_EQUIPAMENTO[tipo]) throw new Error('Escolha entre troca de refil e manutenção.')

  const produto = produtos.get(equipamento.produtoId)
  const refil = refilDoEquipamento(equipamento)
  if (tipo === 'troca_refil' && !refil) {
    throw new Error('Este produto não tem refil compatível no catálogo. Vincule um refil a ele em Produtos.')
  }
  // A manutenção leva o próprio aparelho, para a Ordem de Serviço dizer o que
  // foi consertado; se o que está na ficha é um refil avulso, vai sem produto —
  // senão a conclusão a leria como troca.
  const produtoIds = tipo === 'troca_refil'
    ? [refil.id]
    : (produto && produto.tipo !== 'refil' ? [produto.id] : [])
  const dia = data || hojeISO()
  const total = Number(valor || 0)

  const ag = await salvarAgendamento({
    clienteId: equipamento.clienteId,
    equipamentoId: equipamento.id,
    tipo,
    data: dia,
    status: 'concluido',
    concluidoEm: dia,
    produtoIds,
    observacoes: observacoes || '',
    valor: total,
    parcelas: 1,
    formaPagamento: formaPagamento || 'pix',
    statusPagamento: total > 0 ? (statusPagamento || 'pago') : 'pendente',
    lancarFinanceiro: total > 0,
  })
  await aplicarEfeitosConclusao(ag)
  return ag
}

// O que foi feito num aparelho da ficha, do mais recente para o mais antigo:
// a instalação, as trocas de refil e as manutenções concluídas.
//
// Serviço que diz o aparelho (migração 026) é dele e de mais nenhum. Os de
// antes não dizem, e são reconhecidos pelos produtos: o próprio aparelho ou um
// refil que o serve. Com dois aparelhos iguais na ficha, esses antigos
// aparecem nos dois — não há como saber em qual deles foi.
//
// Cada item: { id, quando, servico } — `servico` é o agendamento, ou null na
// linha da instalação de um aparelho que entrou na ficha sem serviço nenhum.
export function historicoDoEquipamento(equipamento) {
  if (!equipamento) return []
  const produto = produtos.get(equipamento.produtoId)
  const servidos = new Set([equipamento.produtoId, ...refisDoAparelho(produto).map((r) => r.id)])
  const unicoNaFicha = equipamentos.list().filter((e) => e.clienteId === equipamento.clienteId).length === 1

  const servicos = agendamentos.list().filter((a) => {
    if (a.clienteId !== equipamento.clienteId || a.status !== 'concluido') return false
    if (a.equipamentoId) return a.equipamentoId === equipamento.id
    const ids = a.produtoIds?.length ? a.produtoIds : (a.produtoId ? [a.produtoId] : [])
    if (ids.length) return ids.some((pid) => servidos.has(pid))
    // Manutenção sem produto só tem um dono possível: o único aparelho da ficha.
    return a.tipo === 'manutencao' && unicoNaFicha
  })

  const itens = servicos.map((a) => ({ id: a.id, quando: a.concluidoEm || a.data, servico: a }))
  // Aparelho que entrou na ficha sem venda nem serviço: a data de instalação
  // da ficha é o começo da história dele.
  if (equipamento.dataInstalacao && !servicos.some((a) => a.tipo === 'instalacao')) {
    itens.push({ id: `instalacao:${equipamento.id}`, quando: equipamento.dataInstalacao, servico: null })
  }
  return itens.sort((a, b) => String(b.quando).localeCompare(String(a.quando)))
}

// Coloca um aparelho na ficha do cliente SEM gerar venda, item nem financeiro.
//
// É para o aparelho que já está na casa da pessoa e não passou por aqui: veio
// de brinde, foi instalado por outra empresa, sobrou de um contrato antigo. O
// que interessa é acompanhá-lo — o ciclo de troca de refil já sai agendado a
// partir da data de instalação —, e inventar uma venda que nunca houve só suja
// o faturamento do mês.
//
// Não duplica: se o cliente já tem esse mesmo produto na ficha, devolve o
// equipamento existente em vez de criar um segundo.
export async function registrarEquipamento({ clienteId, produtoId, dataInstalacao, quantidade = 1 }) {
  if (!clienteId || !produtoId) throw new Error('cliente e produto são obrigatórios')

  const base = dataInstalacao || hojeISO()
  // `quantidade` é quantos aparelhos daquele modelo estão na casa do cliente:
  // cada um vira um registro próprio, porque cada um troca o refil no seu dia.
  // Os que já estavam na ficha contam, para não duplicar quem reabre o form.
  const alvo = Math.max(1, Math.floor(Number(quantidade) || 1))
  const registros = equipamentos
    .list()
    .filter((eq) => eq.clienteId === clienteId && eq.produtoId === produtoId)
    .slice(0, alvo)

  while (registros.length < alvo) {
    registros.push(await equipamentos.create({
      clienteId,
      produtoId,
      dataInstalacao: base,
      dataUltimaTroca: '',
    }))
  }

  for (const equipamento of registros) await agendarProximaTroca(equipamento)
  return registros
}

// Exclui uma ordem de serviço (agendamento). Na tela de Serviços só é
// permitido para as canceladas; quem apaga outras é a ficha do cliente, que
// usa `excluirServico` direto e avisa o que sai junto.
export async function excluirAgendamento(id) {
  const ag = agendamentos.get(id)
  if (!ag) return
  if (ag.status !== 'cancelado') {
    throw new Error('Só é possível excluir ordens de serviço canceladas.')
  }
  await excluirServico(id)
}

// Apaga um serviço de qualquer situação — inclusive concluído — para o
// registro feito por engano (cliente errado, troca lançada duas vezes, data
// que não aconteceu). Leva junto as contas a receber dele, mesmo as já
// recebidas: o dinheiro de um serviço que não existiu também não existiu.
//
// Troca de refil concluída mexeu no aparelho (ver aplicarEfeitosConclusao):
// marcou a última troca e empurrou a próxima. Apagar só a linha deixaria o
// aparelho contando a partir de uma troca que não houve, então isso volta para
// a troca anterior que sobrou no histórico — ou para a instalação. A próxima
// troca só é movida se ainda estiver onde aquela conclusão a pôs; remarcada à
// mão, fica onde você deixou.
//
// Instalação concluída NÃO tira o aparelho da ficha: ele pode estar lá por
// outro motivo, e "Remover da ficha" existe para quando for o caso.
export async function excluirServico(id) {
  const ag = agendamentos.get(id)
  if (!ag) return

  const afetados = []
  if (ag.status === 'concluido' && ag.tipo === 'troca_refil') {
    const base = ag.concluidoEm || ag.data
    const ids = ag.produtoIds?.length ? ag.produtoIds : (ag.produtoId ? [ag.produtoId] : [])
    const doServico = ag.equipamentoId ? equipamentos.get(ag.equipamentoId) : null
    for (const pid of ids) {
      const refil = produtos.get(pid)
      if (refil?.tipo !== 'refil') continue
      // O mesmo critério da conclusão para achar o aparelho da troca.
      const servidos = [...aparelhosDoRefil(refil).map((a) => a.id), refil.id]
      const eq = doServico && servidos.includes(doServico.produtoId)
        ? doServico
        : equipamentos.list().find((e) => e.clienteId === ag.clienteId && servidos.includes(e.produtoId))
      // Só desfaz se foi ESTA troca que marcou a data — uma troca antiga
      // lançada fora de ordem nunca mexeu nela.
      if (eq && eq.dataUltimaTroca === base) afetados.push({ eq, refil, base })
    }
  }

  for (const l of lancamentos.list().filter((l) => l.agendamentoId === id)) {
    await lancamentos.remove(l.id)
  }
  await agendamentos.remove(id)

  for (const { eq, refil, base } of afetados) {
    const anterior = historicoDoEquipamento(eq)
      .find((item) => item.servico?.tipo === 'troca_refil')?.quando || ''
    await equipamentos.update(eq.id, { dataUltimaTroca: anterior })
    await moverTrocaAberta({
      clienteId: ag.clienteId,
      refil,
      de: base,
      para: anterior || eq.dataInstalacao,
      meses: Number(ag.intervaloTrocaMeses) || Number(eq.intervaloTrocaMeses) || 0,
    })
  }
}

// Move um serviço para outro dia. Passa pela sincronização do financeiro
// porque o vencimento das parcelas é calculado a partir da data do agendamento
// — remarcar sem isso deixaria a cobrança vencendo no dia antigo.
export async function remarcarAgendamento(id, data, hora) {
  const ag = agendamentos.get(id)
  if (!ag) return null
  const atualizado = await agendamentos.update(id, { data, hora: hora || '' })
  return sincronizarFinanceiro(atualizado)
}

// O que um serviço reagendado leva para a data nova. Ficam DE FORA, de
// propósito: a Ordem de Serviço já emitida, o vínculo com o lançamento, a data
// de conclusão e os próprios campos do reagendamento — tudo isso pertence ao
// registro que ficou no dia original.
const CAMPOS_HERDADOS_AO_REAGENDAR = [
  'clienteId', 'tipo', 'observacoes', 'produtoIds', 'produtoQuantidades', 'produtoId',
  'valor', 'formaPagamento', 'parcelas', 'statusPagamento', 'taxaCartao',
  'lancarFinanceiro', 'intervaloTrocaMeses', 'vendaOrigemId', 'origemAtividadeId',
  'equipamentoId',
]

// O registro carregado do banco tem uma chave por coluna (null vira ''), então
// `undefined` aqui só significa uma coisa: a migração ainda não rodou. Vale a
// pena avisar ANTES de gravar qualquer coisa — o erro do banco viria no meio do
// caminho e deixaria um duplicado para trás.
function exigirMigracaoDoReagendamento(original) {
  if (original.reagendadoParaId === undefined) {
    throw new Error(
      'Reagendar precisa da migração 024. Rode sql/024_reagendamento.sql no SQL Editor ' +
      'do Supabase e recarregue esta página.',
    )
  }
}

// Reagenda um serviço: o dia original CONTINUA existindo, encerrado como
// `reagendado`, e um serviço novo nasce na data combinada.
//
// É a diferença entre remarcar e reagendar, e ela importa. remarcarAgendamento
// MOVE o registro — bom para corrigir um erro de digitação, péssimo para
// registrar que o cliente desmarcou, porque apaga o fato de ter desmarcado.
// Aqui os dois lados ficam ligados (reagendadoParaId / reagendadoDeId), então a
// agenda da semana passada continua contando a história inteira.
export async function reagendarAgendamento(id, { data, hora = '', motivo = '' } = {}) {
  const original = agendamentos.get(id)
  if (!original) throw new Error('Serviço não encontrado.')
  if (!data) throw new Error('Escolha a nova data do serviço.')
  if (original.status !== 'agendado') {
    throw new Error('Só um serviço ainda agendado pode ser reagendado.')
  }
  exigirMigracaoDoReagendamento(original)

  const herdado = {}
  for (const campo of CAMPOS_HERDADOS_AO_REAGENDAR) {
    if (original[campo] !== undefined) herdado[campo] = original[campo]
  }

  const novo = await agendamentos.create({
    ...herdado,
    data,
    hora: hora || '',
    status: 'agendado',
    reagendadoDeId: original.id,
    criadoPor: usuarioAtual(),
    automatico: false,
  }).catch(explicarColunaFaltante)

  // O dinheiro segue o serviço. As parcelas trocam de dono em vez de serem
  // apagadas e recriadas: assim o que já foi recebido continua recebido, e o
  // vencimento passa a acompanhar a data nova pela sincronia lá embaixo.
  // Recriar do zero daria um lançamento novo em cima de um pagamento antigo —
  // receita contada duas vezes no relatório do mês.
  for (const l of lancamentos.list().filter((l) => l.agendamentoId === original.id)) {
    await lancamentos.update(l.id, { agendamentoId: novo.id })
  }

  await agendamentos.update(original.id, {
    status: 'reagendado',
    reagendadoParaId: novo.id,
    motivoReagendamento: motivo || '',
    lancamentoId: '',
  }).catch(explicarColunaFaltante)

  return sincronizarFinanceiro(novo)
}

// Editar e reagendar no mesmo gesto — é o que acontece quando alguém abre o
// serviço, troca a data e diz que foi o cliente que não pôde. O resto do que
// mudou (produtos, valor, observações) é gravado no registro ORIGINAL antes,
// ainda no dia antigo, porque reagendarAgendamento copia o serviço novo a partir
// dele: na ordem inversa, as edições ficariam no dia que foi encerrado.
export async function editarEReagendar(form, motivo = '') {
  const original = agendamentos.get(form.id)
  if (!original) throw new Error('Serviço não encontrado.')
  if (original.status !== 'agendado') {
    throw new Error('Só um serviço ainda agendado pode ser reagendado.')
  }
  exigirMigracaoDoReagendamento(original)

  await salvarAgendamento({ ...form, data: original.data, hora: original.hora })
  return reagendarAgendamento(form.id, { data: form.data, hora: form.hora, motivo })
}

// Os dois lados de um reagendamento, para a tela mostrar de onde veio e para
// onde foi. `motivo` mora no registro ANTIGO — é lá que ele foi escrito.
export function reagendamentoDe(a) {
  if (!a) return null
  const anterior = a.reagendadoDeId ? agendamentos.get(a.reagendadoDeId) : null
  const seguinte = a.reagendadoParaId ? agendamentos.get(a.reagendadoParaId) : null
  if (!anterior && !seguinte) return null
  return { anterior, seguinte, motivo: a.motivoReagendamento || anterior?.motivoReagendamento || '' }
}

// ---- Atividades: o diário de trabalho ----

const precisaDeRetorno = (a) => a.status === 'concluida' && a.resultado === 'retornar'

function tituloPadrao(form) {
  const rotulo = TIPOS_ATIVIDADE[form.tipo] ?? 'Atividade'
  const cliente = clientes.get(form.clienteId)
  return cliente ? `${rotulo} — ${cliente.nome}` : rotulo
}

// Cria (ou remarca) a atividade de retorno ligada a uma que acabou de ser
// concluída. Reeditar a mesma atividade não pode gerar um segundo retorno, por
// isso um desdobramento ainda em aberto é ATUALIZADO em vez de duplicado.
async function marcarRetorno(origem, retorno) {
  const cliente = clientes.get(origem.clienteId)
  const dados = {
    data: retorno.data,
    hora: retorno.hora || '',
    tipo: retorno.tipo || (origem.tipo === 'nota' ? 'ligacao' : origem.tipo),
    titulo: retorno.titulo || `Retornar — ${cliente?.nome || origem.titulo || 'contato'}`,
    descricao: retorno.descricao || '',
    status: 'pendente',
    clienteId: origem.clienteId || '',
    responsavel: origem.responsavel || usuarioAtual(),
    criadoPor: usuarioAtual(),
    origemAtividadeId: origem.id,
  }

  const emAberto = atividades
    .list()
    .find((a) => a.origemAtividadeId === origem.id && a.status === 'pendente')

  return emAberto ? atividades.update(emAberto.id, dados) : atividades.create(dados)
}

// Grava uma atividade. `retorno` ({ data, hora, titulo }) é o próximo passo.
//
// A REGRA DO PRÓXIMO PASSO: concluir com resultado "retornar depois" SEM data de
// retorno é recusado aqui, na camada de dados, e não só no formulário — assim a
// regra vale para todas as telas que criam atividade (agenda, dashboard, ficha
// do cliente) sem precisar ser repetida em cada uma.
export async function salvarAtividade(form, retorno) {
  const concluida = form.status === 'concluida'
  const dados = {
    ...form,
    tipo: form.tipo || 'ligacao',
    status: form.status || 'pendente',
    titulo: String(form.titulo || '').trim() || tituloPadrao(form),
    hora: form.hora || '',
    duracaoMin: form.duracaoMin === '' || form.duracaoMin == null ? '' : Number(form.duracaoMin),
    // Resultado e data de conclusão só existem em atividade concluída; reabrir
    // uma tarefa tem que limpar os dois, senão fica um rastro que mente.
    resultado: concluida ? (form.resultado || '') : '',
    concluidaEm: concluida ? (form.concluidaEm || hojeISO()) : '',
    responsavel: form.responsavel || usuarioAtual(),
    criadoPor: form.criadoPor || usuarioAtual(),
  }

  if (precisaDeRetorno(dados) && !retorno?.data) {
    throw new Error(
      'Marque a data do retorno: uma atividade que termina em "retornar depois" ' +
      'precisa deixar o próximo passo agendado.',
    )
  }

  const atividade = form.id ? await atividades.update(form.id, dados) : await atividades.create(dados)

  if (precisaDeRetorno(atividade) && retorno?.data) {
    await marcarRetorno(atividade, retorno)
  }

  return atividade
}

// Conclui uma atividade registrando o desfecho. `retorno` segue a mesma regra
// de salvarAtividade.
export async function concluirAtividade(id, { resultado, descricao, retorno } = {}) {
  const atual = atividades.get(id)
  if (!atual) return null
  return salvarAtividade(
    {
      ...atual,
      status: 'concluida',
      resultado: resultado || atual.resultado || 'sucesso',
      descricao: descricao ?? atual.descricao,
      concluidaEm: hojeISO(),
    },
    retorno,
  )
}

export async function remarcarAtividade(id, data, hora) {
  return atividades.update(id, { data, hora: hora || '' })
}

export async function cancelarAtividade(id) {
  return atividades.update(id, { status: 'cancelada', resultado: '', concluidaEm: '' })
}

export async function reabrirAtividade(id) {
  return atividades.update(id, { status: 'pendente', resultado: '', concluidaEm: '' })
}

export async function excluirAtividade(id) {
  await atividades.remove(id)
}

// ---- A corrente: de onde veio, no que deu ----

export function origemDe(registro) {
  const id = registro?.origemAtividadeId
  return id ? atividades.get(id) : null
}

// A trilha até a raiz, da mais antiga para a mais recente. O limite e o
// controle de repetidos são proteção contra ciclo: um vínculo circular no banco
// não pode travar a tela num laço infinito.
export function trilhaDeOrigem(registro, limite = 10) {
  const trilha = []
  const vistos = new Set()
  let atual = origemDe(registro)
  while (atual && !vistos.has(atual.id) && trilha.length < limite) {
    vistos.add(atual.id)
    trilha.unshift(atual)
    atual = origemDe(atual)
  }
  return trilha
}

// O que nasceu de uma atividade: outras atividades, negociações, serviços e vendas.
export function desdobramentosDe(atividadeId) {
  if (!atividadeId) return { atividades: [], oportunidades: [], agendamentos: [], vendas: [] }
  return {
    atividades: atividades.list().filter((a) => a.origemAtividadeId === atividadeId),
    oportunidades: oportunidades.list().filter((o) => o.origemAtividadeId === atividadeId),
    agendamentos: agendamentos.list().filter((a) => a.origemAtividadeId === atividadeId),
    vendas: vendas.list().filter((v) => v.origemAtividadeId === atividadeId),
  }
}

// ---- Agenda: a visão unificada ----

// Um "evento" é o formato comum entre coisas de origens diferentes que dividem
// o mesmo calendário. A tela desenha eventos e não precisa saber se por trás
// está uma atividade, um serviço em campo ou uma conta a vencer.
export const FONTES_AGENDA = {
  atividade: 'Atividades',
  agendamento: 'Serviços',
  vencimento: 'Vencimentos',
}

export const FONTES_PADRAO = ['atividade', 'agendamento']

function eventoDaAtividade(a) {
  return {
    id: `atividade:${a.id}`,
    fonte: 'atividade',
    registro: a,
    data: a.data,
    hora: a.hora || '',
    tipo: a.tipo,
    titulo: a.titulo || TIPOS_ATIVIDADE[a.tipo] || 'Atividade',
    detalhe: clientes.get(a.clienteId)?.nome || '',
    clienteId: a.clienteId || '',
    responsavel: a.responsavel || '',
    pendente: a.status === 'pendente',
    concluido: a.status === 'concluida',
    cancelado: a.status === 'cancelada',
  }
}

function eventoDoAgendamento(ag) {
  return {
    id: `agendamento:${ag.id}`,
    fonte: 'agendamento',
    registro: ag,
    data: ag.data,
    hora: ag.hora || '',
    tipo: ag.tipo,
    titulo: TIPOS_AGENDAMENTO[ag.tipo] ?? ag.tipo,
    detalhe: clientes.get(ag.clienteId)?.nome ?? '(cliente removido)',
    clienteId: ag.clienteId || '',
    responsavel: '',
    pendente: ag.status === 'agendado',
    concluido: ag.status === 'concluido',
    cancelado: ag.status === 'cancelado',
    reagendado: ag.status === 'reagendado',
  }
}

function eventoDoLancamento(l) {
  const entrada = l.tipo === 'entrada'
  return {
    id: `vencimento:${l.id}`,
    fonte: 'vencimento',
    registro: l,
    data: l.vencimento,
    hora: '',
    tipo: l.tipo,
    titulo: l.descricao || (entrada ? 'A receber' : 'A pagar'),
    detalhe: clientes.get(l.clienteId)?.nome || '',
    clienteId: l.clienteId || '',
    responsavel: '',
    valor: Number(l.valor || 0),
    pendente: l.status === 'previsto',
    concluido: l.status === 'realizado',
    cancelado: false,
  }
}

const ordenarEventos = (lista) => lista.sort((a, b) => chaveOrdem(a).localeCompare(chaveOrdem(b)))

// Eventos de um intervalo de datas (ISO, inclusivo nas duas pontas).
// Vencimentos ficam fora por padrão: são dinheiro, não compromisso, e
// poluiriam a agenda de trabalho de quem só quer saber o que fazer no dia.
export function eventosNoPeriodo(de, ate, fontes = FONTES_PADRAO) {
  const dentro = (iso) => !!iso && iso >= de && iso <= ate
  const eventos = []

  if (fontes.includes('atividade')) {
    for (const a of atividades.list()) if (dentro(a.data)) eventos.push(eventoDaAtividade(a))
  }
  if (fontes.includes('agendamento')) {
    for (const ag of agendamentos.list()) if (dentro(ag.data)) eventos.push(eventoDoAgendamento(ag))
  }
  if (fontes.includes('vencimento')) {
    for (const l of lancamentos.list()) if (dentro(l.vencimento)) eventos.push(eventoDoLancamento(l))
  }

  return ordenarEventos(eventos)
}

export function eventosDoDia(dia, fontes = FONTES_PADRAO) {
  return eventosNoPeriodo(dia, dia, fontes)
}

// Agrupados por data — o formato que a grade do calendário consome.
export function eventosPorDia(de, ate, fontes = FONTES_PADRAO) {
  const mapa = new Map()
  for (const evento of eventosNoPeriodo(de, ate, fontes)) {
    if (!mapa.has(evento.data)) mapa.set(evento.data, [])
    mapa.get(evento.data).push(evento)
  }
  return mapa
}

// Pendências que ficaram para trás.
//
// Elas aparecem no topo do dia de HOJE, e não no dia em que foram marcadas —
// senão uma tarefa esquecida sai do campo de visão para sempre. É assim que uma
// agenda costuma falhar, e é o que este bloco existe para evitar.
export function pendenciasAtrasadas(ate = hojeISO(), fontes = FONTES_PADRAO) {
  const eventos = []
  if (fontes.includes('atividade')) {
    for (const a of atividades.list()) {
      if (a.status === 'pendente' && a.data && a.data < ate) eventos.push(eventoDaAtividade(a))
    }
  }
  if (fontes.includes('agendamento')) {
    for (const ag of agendamentos.list()) {
      if (ag.status === 'agendado' && ag.data && ag.data < ate) eventos.push(eventoDoAgendamento(ag))
    }
  }
  return ordenarEventos(eventos)
}

// A próxima coisa marcada para um cliente — inclusive se estiver atrasada, que
// continua sendo o próximo passo, só que tarde. Um cliente sem próximo passo é
// um cliente que você vai esquecer; a ficha destaca essa ausência.
export function proximoPasso(clienteId) {
  if (!clienteId) return null
  const eventos = [
    ...atividades
      .list()
      .filter((a) => a.clienteId === clienteId && a.status === 'pendente' && a.data)
      .map(eventoDaAtividade),
    ...agendamentos
      .list()
      .filter((a) => a.clienteId === clienteId && a.status === 'agendado' && a.data)
      .map(eventoDoAgendamento),
  ]
  const proximo = ordenarEventos(eventos)[0]
  return proximo ? { ...proximo, atrasado: proximo.data < hojeISO() } : null
}

// Tudo o que já aconteceu com um cliente, do mais recente para o mais antigo:
// contatos, serviços, vendas e pagamentos. É aqui que "o cliente falou tal
// coisa" fica consultável — antes de ligar você lê os últimos itens e sabe
// exatamente onde a conversa parou.
export function linhaDoTempoDoCliente(clienteId) {
  const itens = []

  for (const a of atividades.list().filter((x) => x.clienteId === clienteId)) {
    itens.push({
      id: `atividade:${a.id}`,
      quando: a.data,
      categoria: 'atividade',
      titulo: a.titulo || TIPOS_ATIVIDADE[a.tipo] || 'Atividade',
      detalhe: a.descricao || '',
      registro: a,
    })
  }

  for (const ag of agendamentos.list().filter((x) => x.clienteId === clienteId)) {
    itens.push({
      id: `agendamento:${ag.id}`,
      quando: ag.concluidoEm || ag.data,
      categoria: 'agendamento',
      titulo: TIPOS_AGENDAMENTO[ag.tipo] ?? ag.tipo,
      detalhe: ag.observacoes || '',
      registro: ag,
    })
  }

  // A negociação entra pela data em que fechou; enquanto está aberta, pela data
  // em que nasceu — é quando ela de fato aconteceu na história do cliente.
  for (const o of oportunidades.list().filter((x) => x.clienteId === clienteId)) {
    itens.push({
      id: `oportunidade:${o.id}`,
      quando: o.fechadaEm || String(o.criadoEm || '').slice(0, 10),
      categoria: 'oportunidade',
      titulo: o.titulo || 'Negociação',
      detalhe: [
        rotuloDoNegocio(o),
        Number(o.valorEstimado || 0) ? formatBRL(o.valorEstimado) : '',
        o.motivoPerda ? MOTIVOS_PERDA[o.motivoPerda] ?? o.motivoPerda : '',
      ].filter(Boolean).join(' · '),
      registro: o,
    })
  }

  for (const v of vendas.list().filter((x) => x.clienteId === clienteId)) {
    itens.push({
      id: `venda:${v.id}`,
      quando: v.data,
      categoria: 'venda',
      titulo: `Venda ${v.numero || ''}`.trim(),
      detalhe: itensDaVenda(v.id).map((i) => i.descricao).filter(Boolean).join(', '),
      registro: v,
    })
  }

  for (const l of lancamentos.list().filter((x) => x.clienteId === clienteId && x.status === 'realizado')) {
    itens.push({
      id: `lancamento:${l.id}`,
      quando: l.dataPagamento,
      categoria: 'pagamento',
      titulo: l.descricao || 'Pagamento',
      detalhe: '',
      registro: l,
    })
  }

  return itens
    .filter((i) => i.quando)
    .sort((a, b) => String(b.quando).localeCompare(String(a.quando)))
}

// Fechamento do dia: o relatório sai do que já foi registrado, sem digitação.
//
// Dois critérios diferentes, de propósito:
//   O QUE EU FIZ    -> pela data de CONCLUSÃO (uma tarefa atrasada que você
//                      resolveu hoje conta no dia de hoje, que é a leitura
//                      honesta do seu dia).
//   O QUE ESTAVA NA -> pela data MARCADA (o que a agenda prometia para o dia).
//   AGENDA
export function resumoDoDia(dia) {
  const em = (iso) => String(iso || '').slice(0, 10) === dia
  const todas = atividades.list()

  const concluidas = todas.filter((a) => a.status === 'concluida' && em(a.concluidaEm))
  const pendentes = todas.filter((a) => a.status === 'pendente' && em(a.data))
  const contatos = concluidas.filter((a) => !['tarefa', 'nota'].includes(a.tipo))

  const porResultado = Object.keys(RESULTADOS_ATIVIDADE).map((chave) => ({
    resultado: chave,
    quantidade: concluidas.filter((a) => a.resultado === chave).length,
  })).filter((r) => r.quantidade > 0)

  const porTipo = Object.keys(TIPOS_ATIVIDADE).map((chave) => ({
    tipo: chave,
    quantidade: concluidas.filter((a) => a.tipo === chave).length,
  })).filter((t) => t.quantidade > 0)

  const servicos = agendamentos.list().filter((a) => a.status === 'concluido' && em(a.concluidoEm || a.data))
  const servicosPendentes = agendamentos.list().filter((a) => a.status === 'agendado' && em(a.data))
  const vendasFechadas = vendas.list().filter((v) => v.status === 'confirmada' && em(v.data))
  const recebidos = lancamentos
    .list()
    .filter((l) => l.tipo === 'entrada' && l.status === 'realizado' && em(l.dataPagamento) && !ehAjuste(l))
  const pagos = lancamentos
    .list()
    .filter((l) => l.tipo === 'saida' && l.status === 'realizado' && em(l.dataPagamento) && !ehAjuste(l))

  // Os retornos que você deixou marcados a partir do que fez hoje: a medida de
  // quantos clientes saíram do dia com um próximo passo definido.
  const idsConcluidas = new Set(concluidas.map((a) => a.id))
  const retornosMarcados = todas.filter(
    (a) => a.status === 'pendente' && a.origemAtividadeId && idsConcluidas.has(a.origemAtividadeId),
  )

  const somar = (lista) => lista.reduce((s, l) => s + Number(l.valor || 0), 0)

  return {
    dia,
    concluidas,
    pendentes,
    contatos,
    porResultado,
    porTipo,
    servicos,
    servicosPendentes,
    // Tudo que ainda está em aberto NESTE dia, das duas fontes — o mesmo
    // critério do botão "Fechar o dia", para os dois números não se
    // contradizerem na mesma tela.
    emAberto: pendentes.length + servicosPendentes.length,
    vendasFechadas,
    totalVendido: vendasFechadas.reduce((s, v) => s + Number(v.total || 0), 0),
    recebidos,
    totalRecebido: somar(recebidos),
    pagos,
    totalPago: somar(pagos),
    retornosMarcados,
    vazio:
      concluidas.length === 0 && pendentes.length === 0 && servicosPendentes.length === 0 &&
      servicos.length === 0 && vendasFechadas.length === 0 &&
      recebidos.length === 0 && pagos.length === 0,
  }
}

// ---- Fotos únicas (perfil do cliente e imagem do produto) ----
// Guardadas no mesmo bucket privado, em caminhos fixos por id (upsert: cada
// novo envio sobrescreve o anterior). A coluna guarda o caminho; a URL de
// exibição é anexada ao item no cache.

async function subirImagemUnica(caminho, arquivo) {
  const comprimida = await comprimir(arquivo, { maxWidthOrHeight: 800 })
  const { error } = await supabase.storage
    .from(BUCKET)
    .upload(caminho, comprimida, { contentType: 'image/jpeg', upsert: true })
  if (error) throw error
  return assinarUrl(caminho)
}

export async function definirFotoPerfil(clienteId, arquivo) {
  const caminho = `perfil/${clienteId}.jpg`
  const url = await subirImagemUnica(caminho, arquivo)
  await clientes.update(clienteId, { fotoPerfil: caminho })
  cache.clientes = cache.clientes.map((c) => (c.id === clienteId ? { ...c, fotoPerfilUrl: url } : c))
  return url
}

export async function removerFotoPerfil(clienteId) {
  await supabase.storage.from(BUCKET).remove([`perfil/${clienteId}.jpg`])
  await clientes.update(clienteId, { fotoPerfil: '' })
  cache.clientes = cache.clientes.map((c) => (c.id === clienteId ? { ...c, fotoPerfilUrl: '' } : c))
}

export async function definirFotoProduto(produtoId, arquivo) {
  const caminho = `produto/${produtoId}.jpg`
  const url = await subirImagemUnica(caminho, arquivo)
  await produtos.update(produtoId, { foto: caminho })
  cache.produtos = cache.produtos.map((p) => (p.id === produtoId ? { ...p, fotoUrl: url } : p))
  return url
}

export async function removerFotoProduto(produtoId) {
  await supabase.storage.from(BUCKET).remove([`produto/${produtoId}.jpg`])
  await produtos.update(produtoId, { foto: '' })
  cache.produtos = cache.produtos.map((p) => (p.id === produtoId ? { ...p, fotoUrl: '' } : p))
}

// O refil que serve um equipamento: o próprio produto, se já for um refil, ou
// o refil cadastrado como compatível com aquele aparelho.
export function refilDoEquipamento(equipamento) {
  const produto = produtos.get(equipamento?.produtoId)
  if (!produto) return null
  if (produto.tipo === 'refil') return produto
  return refilDoAparelho(produto)
}

// Data prevista da próxima troca de refil de um equipamento do cliente
export function proximaTroca(equipamento) {
  const base = equipamento?.dataUltimaTroca || equipamento?.dataInstalacao
  const meses = mesesDeTroca(refilDoEquipamento(equipamento), equipamento?.intervaloTrocaMeses)
  if (!base || !meses) return null
  return somarMeses(base, meses)
}
