// O relatório financeiro em HTML, pronto para virar PDF.
//
// Mesma divisão da Ordem de Serviço e do Pedido: aqui só se MONTA o documento,
// em JavaScript puro; quem rasteriza é ../documentos/pdf.js. A vantagem é que o
// conteúdo do relatório é testável no Node, sem navegador — e os números de um
// relatório financeiro são exatamente o tipo de coisa que precisa de teste.
//
// A diferença para os outros dois documentos é o tamanho: OS e Pedido cabem numa
// folha sempre. Um relatório anual pode ter centenas de lançamentos, então este
// arquivo QUEBRA o conteúdo em folhas (`<div class="pagina">`) e o rasterizador
// transforma cada folha numa página. Decidir a quebra aqui, e não fatiando a
// imagem por altura, é o que impede uma linha de ser cortada ao meio.

import { formatBRL, variacao, TIPOS_RELATORIO } from '../data/financeiro.js'
import { dataBR, diferencaEmDias, somarDias } from '../lib/datas.js'
import { cabecalhoEmpresa } from '../documentos/empresa.js'

export const esc = (s) => String(s ?? '')
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;')

// Quantas linhas de movimento cabem em cada folha, contadas em "linhas de uma
// linha de texto" (uma descrição comprida que quebra vale por duas — ver
// pesoDaLinha).
//
// Os números vieram de medir a folha renderizada no mesmo iframe que vira PDF:
// uma linha da tabela tem ~24px, e cada linha de texto a mais soma ~12px. A primeira folha do relatório completo leva
// o cabeçalho, o resumo e as categorias, então sobra bem menos espaço — e menos
// ainda quanto mais categorias houver (ver linhasNaPrimeira). Errar para mais
// não corta nada, porque o gerador encolhe a folha que passar da A4, mas
// a folha sai com letra menor que as outras.
const LINHAS_PRIMEIRA_FOLHA = 14
const LINHAS_DEMAIS_FOLHAS = 34
// A folha de rosto dos relatórios de contas a pagar ou a receber: cabeçalho e um quadro
// curto de totais, sem categorias.
const LINHAS_RESUMO_CURTO = 26

// Quanto uma linha ocupa: o texto da descrição, do cliente ou da categoria
// quebra quando é comprido, e cada linha de texto a mais soma meia linha de
// tabela. É estimativa por número de caracteres (a largura das colunas muda
// com o conteúdo), então erra para o lado seguro.
export function pesoDaLinha(l, { nomeCliente = () => '', nomeCategoria = (c) => c, cliente = true, atraso = false } = {}) {
  const linhasDe = (texto, cabe) => Math.ceil(String(texto || '').length / cabe)
  // A coluna de atraso rouba largura da descrição.
  const cabeNaDescricao = (cliente ? 46 : 60) - (atraso ? 10 : 0)
  const linhasDeTexto = Math.max(
    1,
    linhasDe(l.descricao || 'Sem descrição', cabeNaDescricao),
    cliente ? linhasDe(nomeCliente(l.clienteId), 16) : 0,
    linhasDe(nomeCategoria(l.categoria), 14),
  )
  return 1 + (Math.min(linhasDeTexto, 4) - 1) / 2
}

// Reparte uma lista em blocos do tamanho de cada folha. `peso` diz quanto cada
// linha ocupa (1 por padrão).
export function repartirEmFolhas(linhas, naPrimeira = LINHAS_PRIMEIRA_FOLHA, nasDemais = LINHAS_DEMAIS_FOLHAS, peso = () => 1) {
  if (!linhas.length) return [[]]

  const folhas = [[]]
  let resta = naPrimeira
  for (const l of linhas) {
    const p = peso(l)
    if (folhas[folhas.length - 1].length && p > resta) {
      folhas.push([])
      resta = nasDemais
    }
    folhas[folhas.length - 1].push(l)
    resta -= p
  }
  return folhas
}

// A variação percentual já formatada, com o sinal. Sem base anterior não existe
// percentual — devolve '—', e não um "+100%" que sugeriria um crescimento que
// ninguém pode afirmar.
function variacaoTexto(atual, anterior) {
  const v = variacao(atual, anterior)
  if (v === null) return '—'
  const arredondada = Math.round(v)
  return `${arredondada > 0 ? '+' : ''}${arredondada}%`
}

function linhaResumo({ rotulo, atual, anterior, destaque = false, negativoRuim = false }) {
  const classe = [
    destaque ? 'forte' : '',
    negativoRuim && Number(atual) < 0 ? 'ruim' : '',
    destaque && Number(atual) >= 0 ? 'bom' : '',
  ].filter(Boolean).join(' ')

  return `<tr class="${classe}">
    <td class="l">${esc(rotulo)}</td>
    <td class="n">${esc(formatBRL(atual))}</td>
    <td class="n cinza">${esc(formatBRL(anterior))}</td>
    <td class="n cinza">${esc(variacaoTexto(atual, anterior))}</td>
  </tr>`
}

function tabelaCategorias(titulo, itens, total, nomeCategoria) {
  if (!itens.length) {
    return `<div class="bloco">
      <h3>${esc(titulo)}</h3>
      <p class="vazio">Nada no período.</p>
    </div>`
  }

  const linhas = itens.map(({ categoria, total: valor }) => {
    const fatia = total > 0 ? Math.round((valor / total) * 100) : 0
    return `<tr>
      <td class="l">${esc(nomeCategoria(categoria))}</td>
      <td class="n">${esc(formatBRL(valor))}</td>
      <td class="n cinza">${fatia}%</td>
    </tr>`
  }).join('')

  return `<div class="bloco">
    <h3>${esc(titulo)}</h3>
    <table class="cat">${linhas}</table>
  </div>`
}

// Uma linha de movimento. `colunas` diz o que a tabela mostra: o cliente some
// quando nenhuma linha tem cliente (conta a pagar quase nunca tem), e o atraso
// só existe na tabela das atrasadas.
function linhaMovimento(l, nomeCategoria, nomeCliente, colunas = {}) {
  const { cliente = true, atraso = false, emitidoEm = '' } = colunas
  const quando = l.status === 'realizado' ? l.dataPagamento : l.vencimento
  const sinal = l.tipo === 'entrada' ? '' : '−'
  const dias = atraso ? diferencaEmDias(l.vencimento, emitidoEm) : 0
  return `<tr>
    <td class="c">${esc(dataBR(quando))}</td>
    <td class="l">${esc(l.descricao || 'Sem descrição')}</td>
    ${cliente ? `<td class="l cinza">${esc(nomeCliente(l.clienteId))}</td>` : ''}
    <td class="l cinza">${esc(nomeCategoria(l.categoria))}</td>
    ${atraso ? `<td class="n ruim">${dias} dia${dias === 1 ? '' : 's'}</td>` : ''}
    <td class="n ${l.tipo === 'entrada' ? 'bom' : 'ruim'}">${sinal}${esc(formatBRL(l.valor))}</td>
  </tr>`
}

function cabecalhoMovimentos({ cliente = true, atraso = false, rotuloData = 'Data' } = {}) {
  return `<tr class="cabecalho">
      <th class="c">${esc(rotuloData)}</th><th class="l">Descrição</th>
      ${cliente ? '<th class="l">Cliente</th>' : ''}<th class="l">Categoria</th>
      ${atraso ? '<th class="n">Atraso</th>' : ''}<th class="n">Valor</th>
    </tr>`
}

function cabecalhoFolha(logo, titulo, subtitulo) {
  return `<div class="cab">
      ${cabecalhoEmpresa(logo, { espaco: 2, comRedes: false })}
    </div>
    <h1>${esc(titulo)}</h1>
    <div class="sub">${esc(subtitulo)}</div>`
}

function rodape(emitidoEm) {
  return `<div class="rodape">Emitido em ${esc(dataBR(emitidoEm))} · Sistema Waterfall</div>`
}

const contas = (n) => `${n} conta${n === 1 ? '' : 's'}`

// O total de uma seção que mistura entradas e saídas: os dois lados, e não um
// saldo — "a receber 500 e a pagar 800" diz mais do que "−300".
function totalMisto(linhas, { entradas, saidas }) {
  const partes = []
  if (linhas.some((l) => l.tipo === 'entrada')) partes.push(`a receber ${formatBRL(entradas)}`)
  if (linhas.some((l) => l.tipo === 'saida')) partes.push(`a pagar ${formatBRL(saidas)}`)
  return { rotulo: `Total (${contas(linhas.length)})`, valor: partes.join(' · '), junto: true }
}

// Reparte várias seções (cada uma com título e tabela) pelas folhas, uma
// emendada na outra. As capacidades (LINHAS_*) já descontam o título e o
// cabeçalho da tabela da primeira seção da folha; uma seção que começa no meio
// da folha gasta CUSTO_SECAO a mais, e a nota debaixo do título, mais duas (ela tem margem embaixo).
// Uma linha fica sempre guardada para o total, no fim de cada seção. Seção
// vazia ocupa uma linha, com o aviso de que está vazia.
//
// Devolve uma lista de folhas; cada folha é uma lista de pedaços
// { secao, linhas, parte, ultima }.
const CUSTO_SECAO = 3
const CUSTO_NOTA = 2
export function paginarSecoes(secoes, naPrimeira, nasDemais, peso = () => 1) {
  const folhas = [[]]
  let resta = naPrimeira
  const folha = () => folhas[folhas.length - 1]
  const novaFolha = () => { folhas.push([]); resta = nasDemais }

  for (const secao of secoes) {
    const abertura = (secao.nota ? CUSTO_NOTA : 0)
    const primeira = secao.linhas.length ? peso(secao.linhas[0], secao) : 1
    // Sem lugar para o título, a primeira linha e o total, a seção começa na
    // próxima folha. (Numa folha vazia ela entra de qualquer jeito.)
    if (folha().length && resta - CUSTO_SECAO - abertura < primeira + 1) novaFolha()
    resta -= (folha().length ? CUSTO_SECAO : 0) + abertura

    let pedaco = { secao, linhas: [], parte: 1, ultima: false }
    folha().push(pedaco)
    secao.linhas.forEach((l, i) => {
      const p = peso(l, secao)
      const fechando = i === secao.linhas.length - 1 ? 1 : 0
      if (pedaco.linhas.length && p + fechando > resta) {
        novaFolha()
        pedaco = { secao, linhas: [], parte: pedaco.parte + 1, ultima: false }
        folha().push(pedaco)
      }
      pedaco.linhas.push(l)
      resta -= p
    })
    pedaco.ultima = true
    resta -= 1
  }
  return folhas
}

// Uma seção (ou o pedaço dela que cabe nesta folha) em HTML.
function secaoHtml({ secao, linhas, parte, ultima }, ctx) {
  const { nomeCategoria, nomeCliente, emitidoEm } = ctx
  const colunas = { cliente: secao.cliente, atraso: secao.atraso, emitidoEm }
  const continua = parte > 1 ? ' (continuação)' : ''
  if (!secao.linhas.length) {
    return `<div class="bloco">
      <h3>${esc(secao.titulo)}</h3>
      <p class="vazio">${esc(secao.vazio)}</p>
    </div>`
  }
  // A linha de total, no fim da seção: `secao.total` é { rotulo, valor } já
  // em texto, porque a seção mista (a receber e a pagar) diz os dois lados.
  const colspan = 3 + (secao.cliente ? 1 : 0) + (secao.atraso ? 1 : 0)
  // O total misto é texto comprido: numa célula só, da largura da tabela —
  // na coluna Valor (que não quebra) ele alargaria a coluna e espremeria a
  // descrição de todas as linhas acima.
  let total = ''
  if (ultima && secao.total?.junto) {
    total = `<tr class="total"><td class="n" colspan="${colspan + 1}">${esc(secao.total.rotulo)}: ${esc(secao.total.valor)}</td></tr>`
  } else if (ultima && secao.total) {
    total = `<tr class="total"><td class="l" colspan="${colspan}">${esc(secao.total.rotulo)}</td>
        <td class="n">${esc(secao.total.valor)}</td></tr>`
  }
  return `<div class="bloco">
    <h3>${esc(secao.titulo)}${continua}</h3>
    ${secao.nota && parte === 1 ? `<p class="nota">${esc(secao.nota)}</p>` : ''}
    <table class="mov">${cabecalhoMovimentos({ ...colunas, rotuloData: secao.rotuloData })}${
      linhas.map((l) => linhaMovimento(l, nomeCategoria, nomeCliente, colunas)).join('')}${total}</table>
  </div>`
}

// "Atrasadas" quer dizer: venceu ANTES do dia da emissão e não foi paga, e
// venceu até o fim do período. A nota diz a data de corte com todas as letras,
// para quem lê o papel não precisar adivinhar.
function notaAtrasadas(ate, emitidoEm, quitadas = 'pagas') {
  const ontem = somarDias(emitidoEm, -1)
  const corte = ate < ontem ? ate : ontem
  return `Contas vencidas até ${dataBR(corte)} e ainda não ${quitadas}, de qualquer mês.`
}

// Monta o documento inteiro.
//
// `dados`:
//   tipo                    'completo' (padrão), 'pagar', 'pagarAtrasadas',
//                           'receber' ou 'receberAtrasadas' — ver TIPOS_RELATORIO
//   escala, rotuloPeriodo, emCurso, emitidoEm
//   resumo, resumoAnterior  (saída de resumoDoPeriodo)
//   nomeCategoria(chave) -> rótulo
//   nomeCliente(id)      -> nome ou ''
export function montarHtmlRelatorio(dados, logo = '') {
  const {
    tipo = 'completo',
    rotuloPeriodo, rotuloEscala, emCurso, emitidoEm,
    resumo, resumoAnterior,
    nomeCategoria = (c) => c,
    nomeCliente = () => '',
  } = dados

  const titulo = (TIPOS_RELATORIO[tipo] || TIPOS_RELATORIO.completo).titulo
  const subtitulo = `${rotuloEscala} — ${rotuloPeriodo}`
  const ctx = { nomeCategoria, nomeCliente, emitidoEm }
  const pesoDe = (cliente, atraso = false) => (l) => pesoDaLinha(l, { nomeCliente, nomeCategoria, cliente, atraso })
  ctx.peso = (l, secao) => pesoDe(secao.cliente, secao.atraso)(l)
  const avisoEmCurso = emCurso
    ? '<p class="aviso">Período ainda em curso — os números podem mudar até o fechamento.</p>'
    : ''

  const abertos = resumo.abertos ?? {
    aVencer: { entradas: 0, saidas: 0, linhas: [] },
    atrasadas: { entradas: 0, saidas: 0, linhas: [] },
  }
  const temCliente = (linhas) => linhas.some((l) => nomeCliente(l.clienteId))

  const EM_ABERTO = {
    pagar: { lado: 'saida', comAtrasadas: false },
    pagarAtrasadas: { lado: 'saida', comAtrasadas: true },
    receber: { lado: 'entrada', comAtrasadas: false },
    receberAtrasadas: { lado: 'entrada', comAtrasadas: true },
  }
  if (EM_ABERTO[tipo]) {
    return montarContasEmAberto({
      ...EM_ABERTO[tipo],
      logo, titulo, subtitulo, avisoEmCurso, abertos, resumo, emitidoEm, ctx, temCliente,
    })
  }

  const realizados = resumo.movimentos?.realizados ?? []
  // Quanto mais categorias, mais alto o quadro delas e menos linhas sobram
  // na primeira folha (o número base conta duas de cada lado).
  const maisCategorias = Math.max(0, resumo.categorias.saidas.length, resumo.categorias.entradas.length) - 2
  const naPrimeira = Math.max(3, LINHAS_PRIMEIRA_FOLHA - Math.max(0, maisCategorias))
  const folhas = repartirEmFolhas(realizados, naPrimeira, LINHAS_DEMAIS_FOLHAS, pesoDe(true))

  const { aVencer, atrasadas } = abertos
  const projetado = resumo.resultado
    + (aVencer.entradas - aVencer.saidas)
    + (atrasadas.entradas - atrasadas.saidas)

  // O que está em aberto não se compara com o período anterior: o anterior já
  // passou, e o que sobrou dele em aberto está nas atrasadas. Daí o traço.
  const linhaAberto = (rotulo, valor, negativoRuim = false) => `<tr class="${negativoRuim && valor < 0 ? 'ruim' : ''}">
    <td class="l">${esc(rotulo)}</td>
    <td class="n">${esc(formatBRL(valor))}</td>
    <td class="n cinza">—</td>
    <td class="n cinza">—</td>
  </tr>`

  const resumoHtml = `
    <table class="resumo">
      <tr class="cabecalho">
        <th class="l">&nbsp;</th>
        <th class="n">Período</th>
        <th class="n">Anterior</th>
        <th class="n">Variação</th>
      </tr>
      ${linhaResumo({ rotulo: 'Entradas recebidas', atual: resumo.entradas.realizado, anterior: resumoAnterior.entradas.realizado })}
      ${linhaResumo({ rotulo: 'Saídas pagas', atual: resumo.saidas.realizado, anterior: resumoAnterior.saidas.realizado })}
      ${linhaResumo({ rotulo: 'Resultado do caixa', atual: resumo.resultado, anterior: resumoAnterior.resultado, destaque: true, negativoRuim: true })}
      ${linhaAberto('A receber (a vencer no período)', aVencer.entradas)}
      ${linhaAberto('A pagar (a vencer no período)', aVencer.saidas)}
      ${linhaAberto('Atrasadas a receber', atrasadas.entradas)}
      ${linhaAberto('Atrasadas a pagar', atrasadas.saidas)}
      ${linhaAberto('Projetado (com tudo que está em aberto)', projetado, true)}
    </table>
    <p class="nota">
      <strong>Resultado</strong> é o dinheiro que de fato se moveu no período, pela data de pagamento.
      <strong>Atrasadas</strong> são as contas que já venceram e não foram pagas, inclusive de meses anteriores.
      <strong>Projetado</strong> é como o período termina se tudo que está em aberto se confirmar.
    </p>`

  const categoriasHtml = `<div class="colunas">
      ${tabelaCategorias('Saídas por categoria', resumo.categorias.saidas, resumo.saidas.realizado, nomeCategoria)}
      ${tabelaCategorias('Entradas por categoria', resumo.categorias.entradas, resumo.entradas.realizado, nomeCategoria)}
    </div>`

  const paginas = folhas.map((bloco, i) => {
    const primeira = i === 0
    const corpo = bloco.length
      ? `<table class="mov">${cabecalhoMovimentos()}${bloco.map((l) => linhaMovimento(l, nomeCategoria, nomeCliente)).join('')}</table>`
      : '<p class="vazio">Nenhuma movimentação realizada no período.</p>'

    return `<div class="pagina">
      ${cabecalhoFolha(logo, titulo, primeira ? subtitulo : `${subtitulo} — continuação`)}
      ${primeira ? resumoHtml + categoriasHtml : ''}
      <div class="bloco">
        <h3>Movimentações realizadas${folhas.length > 1 ? ` (${i + 1} de ${folhas.length})` : ''}</h3>
        ${corpo}
      </div>
      ${primeira ? avisoEmCurso : ''}
      ${rodape(emitidoEm)}
    </div>`
  })

  // O que está em aberto vai em folhas próprias, e só quando existe: é outra
  // pergunta ("o que ainda falta entrar/sair"), e misturá-la com o que já
  // aconteceu é como um relatório passa a ser lido errado. As atrasadas vêm em
  // seção separada, com os dias de atraso, porque são as que pedem ação.
  const secoes = []
  if (aVencer.linhas.length) {
    secoes.push({
      titulo: 'A vencer no período', linhas: aVencer.linhas, rotuloData: 'Vencimento',
      cliente: temCliente(aVencer.linhas), vazio: '', total: totalMisto(aVencer.linhas, aVencer),
    })
  }
  if (atrasadas.linhas.length) {
    secoes.push({
      titulo: 'Atrasadas', linhas: atrasadas.linhas, rotuloData: 'Venceu em',
      cliente: temCliente(atrasadas.linhas), atraso: true, nota: notaAtrasadas(resumo.ate, emitidoEm), vazio: '',
      total: totalMisto(atrasadas.linhas, atrasadas),
    })
  }
  if (secoes.length) {
    paginarSecoes(secoes, LINHAS_DEMAIS_FOLHAS, LINHAS_DEMAIS_FOLHAS, ctx.peso).forEach((pedacos) => {
      paginas.push(`<div class="pagina">
        ${cabecalhoFolha(logo, titulo, `${subtitulo} — em aberto`)}
        ${pedacos.map((p) => secaoHtml(p, ctx)).join('')}
        ${rodape(emitidoEm)}
      </div>`)
    })
  }

  return paginas.join('')
}

// Os relatórios só de contas a pagar ou só de contas a receber: uma folha de
// rosto curta com os totais e, emendadas, as listas. Cada um traz um lado só —
// entrada não é conta a pagar, e saída não é conta a receber.
function montarContasEmAberto({
  lado, comAtrasadas, logo, titulo, subtitulo, avisoEmCurso, abertos, resumo, emitidoEm, ctx, temCliente,
}) {
  const pagar = lado === 'saida'
  const txt = pagar
    ? { acao: 'pagar', quitadas: 'pagas', nota: 'Só as saídas que ainda não foram pagas.', imprima: 'A pagar + atrasadas' }
    : { acao: 'receber', quitadas: 'recebidas', nota: 'Só as entradas que ainda não foram recebidas.', imprima: 'A receber + atrasadas' }
  const total = pagar ? 'saidas' : 'entradas'
  const doLado = (linhas) => linhas.filter((l) => l.tipo === lado)
  const aVencer = doLado(abertos.aVencer.linhas)
  const atrasadas = comAtrasadas ? doLado(abertos.atrasadas.linhas) : []
  const totalAVencer = abertos.aVencer[total]
  const totalAtrasadas = comAtrasadas ? abertos.atrasadas[total] : 0
  const cliente = temCliente([...aVencer, ...atrasadas])

  const resumoHtml = `
    <table class="resumo">
      <tr class="cabecalho"><th class="l">&nbsp;</th><th class="n">Contas</th><th class="n">Valor</th></tr>
      <tr><td class="l">A vencer no período</td><td class="n">${aVencer.length}</td><td class="n">${esc(formatBRL(totalAVencer))}</td></tr>
      ${comAtrasadas ? `<tr class="${atrasadas.length ? 'ruim' : ''}"><td class="l">Atrasadas</td><td class="n">${atrasadas.length}</td><td class="n">${esc(formatBRL(totalAtrasadas))}</td></tr>` : ''}
      <tr class="forte"><td class="l">Total a ${txt.acao}</td><td class="n">${aVencer.length + atrasadas.length}</td><td class="n">${esc(formatBRL(totalAVencer + totalAtrasadas))}</td></tr>
    </table>
    <p class="nota">${txt.nota}${comAtrasadas ? '' : ` As contas já vencidas não entram neste relatório — para vê-las, imprima "${txt.imprima}".`}</p>`

  const secoes = [{
    titulo: 'A vencer no período', linhas: aVencer, rotuloData: 'Vencimento',
    total: { rotulo: `Total (${contas(aVencer.length)})`, valor: formatBRL(totalAVencer) },
    cliente, vazio: `Nenhuma conta a ${txt.acao} vencendo no período.`,
  }]
  if (comAtrasadas) {
    secoes.push({
      titulo: 'Atrasadas', linhas: atrasadas, nota: notaAtrasadas(resumo.ate, emitidoEm, txt.quitadas),
      total: { rotulo: `Total (${contas(atrasadas.length)})`, valor: formatBRL(totalAtrasadas) },
      rotuloData: 'Venceu em', cliente, atraso: true, vazio: `Nenhuma conta a ${txt.acao} atrasada.`,
    })
  }

  return paginarSecoes(secoes, LINHAS_RESUMO_CURTO, LINHAS_DEMAIS_FOLHAS, ctx.peso).map((pedacos, i) => {
    const primeira = i === 0
    return `<div class="pagina">
      ${cabecalhoFolha(logo, titulo, primeira ? subtitulo : `${subtitulo} — continuação`)}
      ${primeira ? resumoHtml + avisoEmCurso : ''}
      ${pedacos.map((p) => secaoHtml(p, ctx)).join('')}
      ${rodape(emitidoEm)}
    </div>`
  }).join('')
}

export function cssRelatorio() {
  return `
  .pagina{width:210mm;min-height:297mm;padding:12mm 12mm 10mm;box-sizing:border-box;
    font-family:Arial,Helvetica,sans-serif;color:#111;background:#fff;position:relative}
  .cab{text-align:center;border-bottom:2px solid #111;padding-bottom:4mm;margin-bottom:5mm}
  .cab img{height:14mm;object-fit:contain}
  .cab .end{font-size:7.5pt;color:#444;margin-top:1.5mm}
  h1{font-size:15pt;text-align:center;letter-spacing:.5px}
  .sub{font-size:9.5pt;text-align:center;color:#444;margin:1.5mm 0 6mm}
  h3{font-size:9.5pt;margin:0 0 2mm;padding-bottom:1mm;border-bottom:1px solid #bbb}
  table{width:100%;border-collapse:collapse;font-size:8.5pt}
  th{font-weight:bold;font-size:8pt;color:#333}
  td,th{padding:1.4mm 1.5mm;border-bottom:1px solid #e2e2e2;vertical-align:top}
  .cabecalho th{border-bottom:1.5px solid #888}
  .l{text-align:left}.c{text-align:center;white-space:nowrap}
  .n{text-align:right;white-space:nowrap}
  .cinza{color:#555}
  .bom{color:#0a6b3d}.ruim{color:#a11}
  .forte td{font-weight:bold;font-size:9.5pt;border-top:1.5px solid #888}
  .total td{font-weight:bold;border-top:1.5px solid #888;border-bottom:none}
  tr.ruim td{color:#a11}
  .resumo{margin-bottom:2mm}
  .nota{font-size:7.5pt;color:#555;margin-bottom:6mm;line-height:1.4}
  .colunas{display:flex;gap:6mm;margin-bottom:6mm}
  .colunas .bloco{flex:1}
  .bloco{margin-bottom:6mm}
  /* A margem do último bloco empurrava a folha uns pixels além da A4. */
  .pagina > :nth-last-child(2){margin-bottom:0}
  .cat td{padding:1.2mm 1.5mm}
  .vazio{font-size:8.5pt;color:#777;padding:2mm 0}
  .aviso{font-size:8pt;color:#8a6100;background:#fff6e0;border:1px solid #f0d79a;
    padding:2mm 3mm;border-radius:1.5mm;margin-bottom:4mm}
  .rodape{position:absolute;left:12mm;right:12mm;bottom:6mm;
    font-size:7pt;color:#777;text-align:center;border-top:1px solid #ddd;padding-top:2mm}
  `
}

// "relatorio-financeiro-mensal-agosto-de-2026.pdf"; o começo muda com o tipo
// ("contas-a-pagar-…"), para um tipo não sobrescrever o outro na pasta.
export function nomeArquivoRelatorio(rotuloEscala, rotuloPeriodo, tipo = 'completo') {
  const limpo = (s) => String(s || '')
    .normalize('NFD').replace(/\p{Diacritic}/gu, '')
    .replace(/[^\w\s-]/g, '').trim().replace(/\s+/g, '-').toLowerCase()
  const inicio = (TIPOS_RELATORIO[tipo] || TIPOS_RELATORIO.completo).arquivo
  return `${inicio}-${limpo(rotuloEscala)}-${limpo(rotuloPeriodo)}.pdf`
}
