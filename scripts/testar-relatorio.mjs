// Teste do relatório financeiro (src/relatorio/html.js + resumoDoPeriodo).
// Não toca no banco nem no navegador. Uso: node scripts/testar-relatorio.mjs
//
// O que este arquivo protege: um relatório em PDF é lido como verdade e some
// para dentro de uma pasta. Se o total estiver errado, ninguém confere contra o
// sistema — só aparece meses depois, batendo com o contador. Por isso o teste é
// do CONTEÚDO (os números que saem no documento), e não de layout.

import { resumoDoPeriodo, formatBRL } from '../src/data/financeiro.js'
import { montarHtmlRelatorio, repartirEmFolhas, paginarSecoes, nomeArquivoRelatorio, esc } from '../src/relatorio/html.js'
import { intervaloDoRelatorio, rotuloDoRelatorio, somarDias as somarDiasISO } from '../src/lib/datas.js'

let falhas = 0
const check = (cond, msg) => {
  console.log(`${cond ? 'ok ' : 'FALHOU'} ${msg}`)
  if (!cond) falhas++
}
const eq = (a, b, msg) => check(
  JSON.stringify(a) === JSON.stringify(b),
  `${msg}${JSON.stringify(a) === JSON.stringify(b) ? '' : ` — esperado ${JSON.stringify(b)}, veio ${JSON.stringify(a)}`}`,
)

// Agosto de 2026: duas entradas e uma saída realizadas, mais contas em aberto.
// Há também movimento de julho e de setembro, que NÃO podem vazar para agosto.
const lancamentos = [
  { tipo: 'entrada', status: 'realizado', valor: 3000, dataPagamento: '2026-08-03', vencimento: '2026-08-01', categoria: 'venda', descricao: 'Venda 12', clienteId: 'c1' },
  { tipo: 'entrada', status: 'realizado', valor: 500, dataPagamento: '2026-08-20', vencimento: '2026-08-20', categoria: 'servico', descricao: 'Troca de refil', clienteId: 'c2' },
  { tipo: 'saida', status: 'realizado', valor: 800, dataPagamento: '2026-08-10', vencimento: '2026-08-10', categoria: 'fornecedor', descricao: 'Compra de filtros' },
  { tipo: 'entrada', status: 'previsto', valor: 1200, vencimento: '2026-08-28', categoria: 'venda', descricao: 'Venda 13 (2/3)', clienteId: 'c1' },
  { tipo: 'saida', status: 'previsto', valor: 300, vencimento: '2026-08-30', categoria: 'aluguel', descricao: 'Aluguel' },
  // fora de agosto
  { tipo: 'entrada', status: 'realizado', valor: 9999, dataPagamento: '2026-07-15', vencimento: '2026-07-15', categoria: 'venda', descricao: 'Julho' },
  { tipo: 'entrada', status: 'realizado', valor: 7777, dataPagamento: '2026-09-02', vencimento: '2026-09-02', categoria: 'venda', descricao: 'Setembro' },
]

const nomeCategoria = (c) => ({ venda: 'Venda', servico: 'Serviço', fornecedor: 'Fornecedor', aluguel: 'Aluguel' }[c] ?? c)
const nomeCliente = (id) => ({ c1: 'Maria & Cia', c2: 'João <Teste>' }[id] ?? '')

console.log('--- resumoDoPeriodo nas três escalas ---')
{
  const mes = resumoDoPeriodo(lancamentos, intervaloDoRelatorio('mensal', '2026-08-12'))
  eq(mes.entradas.realizado, 3500, 'entradas de agosto (julho e setembro ficam de fora)')
  eq(mes.saidas.realizado, 800, 'saídas de agosto')
  eq(mes.resultado, 2700, 'resultado é o caixa realizado')
  eq(mes.entradas.previsto, 1200, 'a receber em agosto')
  eq(mes.projetado, 3600, 'projetado = (3500+1200) − (800+300)')
  eq(mes.movimentos.realizados.length, 3, 'três movimentos realizados')
  eq(
    mes.movimentos.realizados.map((l) => l.dataPagamento),
    ['2026-08-03', '2026-08-10', '2026-08-20'],
    'listados na ordem em que aconteceram',
  )
  eq(mes.movimentos.previstos.length, 2, 'dois em aberto')
}
{
  // A semana de 02 a 08/08 pega só a venda do dia 03.
  const semana = resumoDoPeriodo(lancamentos, intervaloDoRelatorio('semanal', '2026-08-05'))
  eq(semana.entradas.realizado, 3000, 'a semana pega só o que caiu dentro dela')
  eq(semana.saidas.realizado, 0, 'a compra do dia 10 é de outra semana')
  eq(semana.movimentos.realizados.length, 1, 'um movimento na semana')
}
{
  const ano = resumoDoPeriodo(lancamentos, intervaloDoRelatorio('anual', '2026-08-12'))
  eq(ano.entradas.realizado, 3500 + 9999 + 7777, 'o ano soma julho, agosto e setembro')
  eq(ano.movimentos.realizados.length, 5, 'todos os realizados do ano')
}
{
  const vazio = resumoDoPeriodo(lancamentos, intervaloDoRelatorio('anual', '2020-01-01'))
  eq(vazio.resultado, 0, 'ano sem movimento dá zero')
  eq(vazio.movimentos.realizados, [], 'e nenhuma linha')
}

console.log('\n--- repartirEmFolhas ---')
eq(repartirEmFolhas([], 14, 34).length, 1, 'lista vazia ainda rende uma folha (com o resumo)')
eq(repartirEmFolhas(Array(10).fill('x'), 14, 34).length, 1, '10 linhas cabem na primeira folha')
eq(repartirEmFolhas(Array(14).fill('x'), 14, 34).length, 1, 'exatamente 14 ainda é uma folha')
eq(repartirEmFolhas(Array(15).fill('x'), 14, 34).length, 2, '15 já pede a segunda')
eq(repartirEmFolhas(Array(48).fill('x'), 14, 34).map((f) => f.length), [14, 34], 'primeira menor, demais cheias')
eq(repartirEmFolhas(Array(49).fill('x'), 14, 34).map((f) => f.length), [14, 34, 1], 'a sobra vira a última folha')
{
  // Nenhuma linha pode se perder nem aparecer duas vezes na quebra.
  const linhas = Array.from({ length: 137 }, (_, i) => i)
  const juntas = repartirEmFolhas(linhas, 14, 34).flat()
  eq(juntas, linhas, '137 linhas atravessam a paginação inteiras e na ordem')
}

console.log('\n--- o documento montado ---')
{
  const resumo = resumoDoPeriodo(lancamentos, intervaloDoRelatorio('mensal', '2026-08-12'), '2026-09-04')
  const anterior = resumoDoPeriodo(lancamentos, intervaloDoRelatorio('mensal', '2026-07-12'), '2026-09-04')
  const html = montarHtmlRelatorio({
    rotuloEscala: 'Mensal',
    rotuloPeriodo: rotuloDoRelatorio('mensal', '2026-08-12'),
    emCurso: false,
    emitidoEm: '2026-09-04',
    resumo,
    resumoAnterior: anterior,
    nomeCategoria,
    nomeCliente,
  })

  check(html.includes('Agosto de 2026'), 'traz o período no cabeçalho')
  check(html.includes(esc(formatBRL(3500))), 'mostra o total de entradas')
  check(html.includes(esc(formatBRL(2700))), 'mostra o resultado')
  check(html.includes('Compra de filtros'), 'lista o movimento de saída')
  // O rótulo bonito tem que valer TAMBÉM no quadro de categorias, e não só
  // na lista de movimentos — a chave crua ('fornecedor') não é para ser lida.
  check(html.includes('Fornecedor'), 'categoria sai com o rótulo, não com a chave do banco')
  check(!/>fornecedor</.test(html), 'e a chave crua não aparece em lugar nenhum')
  check(html.includes('Venda 13 (2/3)'), 'lista o que está em aberto')
  check(!html.includes('Julho'), 'não vaza movimento de julho para o relatório de agosto')
  check(html.includes('Emitido em 04/09/2026'), 'carimba a data de emissão')

  // Julho teve 9999 de entrada e agosto 3500: queda de 65%.
  check(html.includes('-65%'), 'compara com o período anterior')

  // O nome do cliente vem do cadastro e pode ter qualquer caractere.
  check(html.includes('João &lt;Teste&gt;'), 'escapa HTML vindo do cadastro')
  check(!html.includes('<Teste>'), 'e não deixa a tag crua passar')

  const folhas = (html.match(/class="pagina"/g) || []).length
  eq(folhas, 2, 'uma folha de realizados + uma de em aberto')
}
{
  // Período em curso precisa avisar: quem arquiva o PDF não vê que o mês ainda
  // não fechou, e compara um mês pela metade com um mês inteiro.
  const resumo = resumoDoPeriodo(lancamentos, intervaloDoRelatorio('mensal', '2026-08-12'), '2026-09-04')
  const html = montarHtmlRelatorio({
    rotuloEscala: 'Mensal', rotuloPeriodo: 'Agosto de 2026', emCurso: true,
    emitidoEm: '2026-08-15', resumo, resumoAnterior: resumo,
  })
  check(html.includes('ainda em curso'), 'avisa que o período não fechou')
}
{
  // Sem movimento nenhum o documento ainda existe, e diz isso.
  const vazio = resumoDoPeriodo([], intervaloDoRelatorio('semanal', '2026-08-05'))
  const html = montarHtmlRelatorio({
    rotuloEscala: 'Semanal', rotuloPeriodo: '02/08/2026 a 08/08/2026', emCurso: false,
    emitidoEm: '2026-08-10', resumo: vazio, resumoAnterior: vazio,
  })
  check(html.includes('Nenhuma movimentação'), 'período vazio diz que está vazio')
  check(html.includes('—'), 'variação sem base anterior vira traço, não +100%')
  eq((html.match(/class="pagina"/g) || []).length, 1, 'uma folha só')
}

console.log('\n--- contas atrasadas ---')
// Dezembro de 2026, emitido no dia 10. A conta de novembro que ninguém pagou é
// exatamente a que o relatório deixava de fora.
const dezembro = [
  { id: 'a', tipo: 'saida', status: 'previsto', valor: 1500, vencimento: '2026-11-05', categoria: 'aluguel', descricao: 'Aluguel de novembro' },
  { id: 'b', tipo: 'saida', status: 'previsto', valor: 200, vencimento: '2026-12-03', categoria: 'fornecedor', descricao: 'Internet' },
  { id: 'c', tipo: 'saida', status: 'previsto', valor: 1500, vencimento: '2026-12-15', categoria: 'aluguel', descricao: 'Aluguel de dezembro' },
  { id: 'd', tipo: 'entrada', status: 'previsto', valor: 900, vencimento: '2026-10-20', categoria: 'venda', descricao: 'Venda 40 (3/3)', clienteId: 'c1' },
  { id: 'e', tipo: 'entrada', status: 'previsto', valor: 700, vencimento: '2026-12-20', categoria: 'venda', descricao: 'Venda 41', clienteId: 'c2' },
  { id: 'f', tipo: 'saida', status: 'realizado', valor: 100, vencimento: '2026-12-01', dataPagamento: '2026-12-01', categoria: 'fornecedor', descricao: 'Luz' },
  // vence em janeiro: não é de dezembro nem está atrasada
  { id: 'g', tipo: 'saida', status: 'previsto', valor: 999, vencimento: '2027-01-10', categoria: 'aluguel', descricao: 'Aluguel de janeiro' },
  // ajuste de saldo nunca entra
  { id: 'h', tipo: 'saida', status: 'previsto', valor: 50, vencimento: '2026-11-01', categoria: 'ajuste', descricao: 'Acerto' },
]
const HOJE = '2026-12-10'
const DEZ = intervaloDoRelatorio('mensal', HOJE)
{
  const r = resumoDoPeriodo(dezembro, DEZ, HOJE)
  eq(r.abertos.atrasadas.linhas.map((l) => l.id), ['d', 'a', 'b'], 'atrasadas: as de meses anteriores e a de dezembro já vencida, por vencimento')
  eq(r.abertos.aVencer.linhas.map((l) => l.id), ['c', 'e'], 'a vencer: só o que vence de hoje até o fim do período')
  eq(r.abertos.atrasadas.saidas, 1700, 'atrasadas a pagar = 1500 + 200')
  eq(r.abertos.atrasadas.entradas, 900, 'atrasadas a receber')
  eq(r.abertos.aVencer.saidas, 1500, 'a pagar a vencer')
  const ids = [...r.abertos.atrasadas.linhas, ...r.abertos.aVencer.linhas].map((l) => l.id)
  eq(new Set(ids).size, ids.length, 'nenhuma conta aparece nos dois grupos')
  check(!ids.includes('g'), 'janeiro não entra em dezembro')
  check(!ids.includes('h'), 'ajuste de saldo não entra')
  eq(r.projetado, 100 * -1 + 700 - 1700, 'o projetado antigo (usado no Dashboard) continua igual')
}
{
  // Um mês que já passou: tudo que ficou em aberto nele é atrasada, e o que
  // vence depois do fim do período não entra.
  const r = resumoDoPeriodo(dezembro, intervaloDoRelatorio('mensal', '2026-11-15'), HOJE)
  eq(r.abertos.atrasadas.linhas.map((l) => l.id), ['d', 'a'], 'novembro: atrasadas até 30/11')
  eq(r.abertos.aVencer.linhas, [], 'mês passado não tem nada a vencer')
}

const docDe = (tipo, r = resumoDoPeriodo(dezembro, DEZ, HOJE)) => montarHtmlRelatorio({
  tipo, rotuloEscala: 'Mensal', rotuloPeriodo: 'Dezembro de 2026', emCurso: true,
  emitidoEm: HOJE, resumo: r, resumoAnterior: r, nomeCategoria, nomeCliente,
})
{
  const html = docDe('completo')
  check(html.includes('Aluguel de novembro'), 'completo: traz a conta atrasada de novembro')
  check(html.includes('Atrasadas a pagar'), 'completo: linha de atrasadas no resumo')
  check(html.includes(esc(formatBRL(1700))), 'completo: total atrasado a pagar')
  check(html.includes('35 dias'), 'completo: dias de atraso (05/11 a 10/12)')
  check(html.includes('Contas vencidas até 09/12/2026'), 'completo: diz a data de corte das atrasadas')
  check(html.includes('A vencer no período'), 'completo: seção do que ainda vai vencer')
  check(html.includes('Relatório financeiro'), 'completo: título')
}
{
  const html = docDe('pagar')
  check(html.includes('Contas a pagar'), 'pagar: título')
  check(html.includes('Aluguel de dezembro'), 'pagar: traz o que vence no período')
  check(!html.includes('Aluguel de novembro'), 'pagar: não traz atrasada')
  check(!html.includes('Internet'), 'pagar: a de dezembro já vencida também é atrasada')
  check(!html.includes('Venda 41'), 'pagar: entrada não é conta a pagar')
  check(!html.includes('Luz'), 'pagar: o que já foi pago não entra')
  check(!html.includes('<th class="l">Cliente</th>'), 'pagar: sem coluna de cliente quando nenhuma conta tem')
  eq((html.match(/class="pagina"/g) || []).length, 1, 'pagar: uma folha só')
}
{
  const html = docDe('pagarAtrasadas')
  check(html.includes('Contas a pagar e atrasadas'), 'pagar+atrasadas: título')
  check(html.includes('Aluguel de dezembro') && html.includes('Aluguel de novembro') && html.includes('Internet'),
    'pagar+atrasadas: as do período e as atrasadas')
  check(!html.includes('Venda 40'), 'pagar+atrasadas: entrada atrasada não é conta a pagar')
  check(html.includes(esc(formatBRL(3200))), 'pagar+atrasadas: total a pagar 1500 + 1700')
}
{
  const html = docDe('receber')
  check(html.includes('Contas a receber'), 'receber: título')
  check(html.includes('Venda 41'), 'receber: traz o que vence no período')
  check(!html.includes('Venda 40'), 'receber: não traz atrasada')
  check(!html.includes('Aluguel'), 'receber: saída não é conta a receber')
  check(html.includes('<th class="l">Cliente</th>'), 'receber: com coluna de cliente')
  check(html.includes('Total a receber'), 'receber: total a receber no resumo')
  check(html.includes('imprima "A receber + atrasadas"'), 'receber: aponta para o relatório com atrasadas')
}
{
  const html = docDe('receberAtrasadas')
  check(html.includes('Contas a receber e atrasadas'), 'receber+atrasadas: título')
  check(html.includes('Venda 41') && html.includes('Venda 40'), 'receber+atrasadas: as do período e as atrasadas')
  check(!html.includes('Aluguel de novembro'), 'receber+atrasadas: saída atrasada não é conta a receber')
  check(html.includes(esc(formatBRL(1600))), 'receber+atrasadas: total a receber 700 + 900')
  check(html.includes('ainda não recebidas'), 'receber+atrasadas: nota fala em recebidas, não pagas')
  check(html.includes('51 dias'), 'receber+atrasadas: dias de atraso (20/10 a 10/12)')
}
{
  // Muitas contas atrasadas: nenhuma se perde nem se repete entre as folhas.
  const muitas = Array.from({ length: 90 }, (_, i) => ({
    id: `x${i}`, tipo: 'saida', status: 'previsto', valor: 10,
    vencimento: somarDiasISO('2026-09-01', i % 60), categoria: 'fornecedor', descricao: `Conta ${i}`,
  }))
  const r = resumoDoPeriodo([...muitas, ...dezembro], DEZ, HOJE)
  const html = docDe('pagarAtrasadas', r)
  const achadas = muitas.filter((l) => html.includes(`>Conta ${l.id.slice(1)}<`))
  eq(achadas.length, 90, '90 atrasadas atravessam as folhas inteiras')
  check((html.match(/class="pagina"/g) || []).length >= 3, 'e ocupam mais de uma folha')
}

console.log('\n--- paginarSecoes ---')
{
  const a = { linhas: Array.from({ length: 30 }, (_, i) => `a${i}`) }
  const b = { linhas: Array.from({ length: 50 }, (_, i) => `b${i}`) }
  const vazia = { linhas: [] }
  const folhas = paginarSecoes([a, vazia, b], 24, 34)
  const todas = folhas.flat().flatMap((p) => p.linhas)
  eq(todas, [...a.linhas, ...b.linhas], 'todas as linhas, na ordem, uma vez só')
  check(folhas.flat().some((p) => p.secao === vazia), 'a seção vazia também sai (com o aviso)')
  check(folhas.every((f, i) => f.reduce((s, p) => s + Math.max(1, p.linhas.length), 0) <= (i === 0 ? 24 : 34)),
    'nenhuma folha passa da capacidade')
  eq(folhas.flat().filter((p) => p.ultima).length, 3, 'cada seção fecha uma vez (é onde vai o total)')
}

console.log('\n--- nome do arquivo ---')
eq(nomeArquivoRelatorio('Mensal', 'Dezembro de 2026', 'pagar'), 'contas-a-pagar-mensal-dezembro-de-2026.pdf', 'nome do só a pagar')
eq(
  nomeArquivoRelatorio('Mensal', 'Dezembro de 2026', 'pagarAtrasadas'),
  'contas-a-pagar-e-atrasadas-mensal-dezembro-de-2026.pdf',
  'nome do a pagar + atrasadas',
)
eq(nomeArquivoRelatorio('Mensal', 'Dezembro de 2026', 'receber'), 'contas-a-receber-mensal-dezembro-de-2026.pdf', 'nome do só a receber')
eq(
  nomeArquivoRelatorio('Mensal', 'Dezembro de 2026', 'receberAtrasadas'),
  'contas-a-receber-e-atrasadas-mensal-dezembro-de-2026.pdf',
  'nome do a receber + atrasadas',
)
eq(
  nomeArquivoRelatorio('Mensal', 'Agosto de 2026'),
  'relatorio-financeiro-mensal-agosto-de-2026.pdf',
  'acento e espaço saem do nome do arquivo',
)
eq(
  nomeArquivoRelatorio('Semanal', '09/08/2026 a 15/08/2026'),
  'relatorio-financeiro-semanal-09082026-a-15082026.pdf',
  'a barra da data não vira pasta no nome do arquivo',
)

console.log(`\n${falhas === 0 ? 'TUDO OK' : `${falhas} FALHA(S)`}`)
process.exit(falhas === 0 ? 0 : 1)
