// Teste das regras das campanhas (supabase/functions/_compartilhado/campanhas.js).
// Não toca no banco nem na rede. Uso: node scripts/testar-campanhas.mjs
//
// Os erros que estes testes pegam são os que custam o número de WhatsApp (envio
// mais rápido que 30 s) ou a confiança do cliente (descadastrar quem disse "vou
// sair agora", mandar "Olá !" para quem não tem nome).

import {
  sortearVersao, versoesValidas, preencher, montarTexto, primeiroNome, proximoIntervalo,
  validarRitmo, validarVersoes, dentroDoHorarioComercial, inicioDoDia, normalizarTelefone,
  lerListaDeContatos, chaveDoTelefone, semTelefoneRepetido, ehPedidoDeSaida, RODAPE_SAIDA, TEXTO_INICIAL,
} from '../supabase/functions/_compartilhado/campanhas.js'

let falhas = 0
const check = (cond, msg) => {
  console.log(`${cond ? 'ok ' : 'FALHOU'} ${msg}`)
  if (!cond) falhas++
}
const eq = (a, b, msg) => check(
  JSON.stringify(a) === JSON.stringify(b),
  `${msg}${JSON.stringify(a) === JSON.stringify(b) ? '' : ` — esperado ${JSON.stringify(b)}, veio ${JSON.stringify(a)}`}`,
)

console.log('--- sortear a versão ---')
eq(sortearVersao(['', '  ', 'Oi'], () => 0.99), 'Oi', 'ignora versões vazias')
eq(sortearVersao(['', ' '], () => 0), null, 'nenhuma versão: null')
eq(sortearVersao([TEXTO_INICIAL], () => 0), null, 'o texto inicial não conta como versão')
eq(sortearVersao(['A', 'B', 'C'], () => 0), 'A', 'sorteio 0 = primeira')
eq(sortearVersao(['A', 'B', 'C'], () => 0.999), 'C', 'sorteio quase 1 = última')
eq(sortearVersao(['A', 'B'], () => 1), 'A', 'sorteio 1 (fora do intervalo) não devolve undefined')
eq(versoesValidas(['Oi', '', TEXTO_INICIAL, ' Tchau ']), ['Oi', 'Tchau'], 'versões válidas')

console.log('--- {{nome}} ---')
eq(preencher('Olá {{nome}}!', 'Maria'), 'Olá Maria!', 'com nome')
eq(preencher('Olá {{nome}}!', null), 'Olá!', 'sem nome não sobra espaço')
eq(preencher('Olá, {{nome}}, tudo bem?', null), 'Olá, tudo bem?', 'sem nome some a vírgula de antes')
eq(preencher('Olá, {{ NOME }}!', 'João'), 'Olá, João!', 'aceita espaço e maiúscula')
eq(preencher('{{nome}}, temos novidade', null), ', temos novidade', 'no começo: some só a variável')
eq(montarTexto('Oi {{nome}}', 'Ana', true), `Oi Ana${RODAPE_SAIDA}`, 'com rodapé de saída')
eq(montarTexto('Oi {{nome}}', 'Ana', false), 'Oi Ana', 'sem rodapé')
eq(primeiroNome('MARIA DA SILVA'), 'Maria', 'primeiro nome, só a inicial maiúscula')
eq(primeiroNome('  joão  '), 'João', 'com espaços e acento')
eq(primeiroNome(''), null, 'vazio')
eq(primeiroNome('5546999990016'), null, 'telefone não é nome')

console.log('--- intervalo entre envios ---')
eq(proximoIntervalo(30, 90, () => 0), 30000, 'mínimo')
eq(proximoIntervalo(30, 90, () => 1), 90000, 'máximo')
eq(proximoIntervalo(5, 10, () => 0), 30000, 'nunca menos de 30 s')
eq(proximoIntervalo(60, 40, () => 1), 60000, 'máximo menor que o mínimo vira o mínimo')
check(Array.from({ length: 200 }, () => proximoIntervalo(30, 90)).every((ms) => ms >= 30000 && ms <= 90000),
  '200 sorteios dentro do intervalo')

console.log('--- ritmo e versões ---')
eq(validarRitmo({ intervaloMin: 30, intervaloMax: 90, limiteDiario: 80 }),
  { intervaloMin: 30, intervaloMax: 90, limiteDiario: 80 }, 'padrão aceito')
check(!!validarRitmo({ intervaloMin: 10, intervaloMax: 90, limiteDiario: 80 }).erro, 'recusa mínimo abaixo de 30 s')
check(!!validarRitmo({ intervaloMin: 60, intervaloMax: 30, limiteDiario: 80 }).erro, 'recusa máximo menor que o mínimo')
check(!!validarRitmo({ intervaloMin: 30, intervaloMax: 90, limiteDiario: 0 }).erro, 'recusa limite 0')
check(!!validarRitmo({ intervaloMin: 30, intervaloMax: 90, limiteDiario: 1001 }).erro, 'recusa limite acima de 1000')
check(!!validarVersoes(['a', 'b', 'c', 'd']).erro, 'recusa 4 versões')
check(!!validarVersoes(['x'.repeat(1001)]).erro, 'recusa versão acima de 1000 caracteres')

console.log('--- horário comercial (Brasília) ---')
check(dentroDoHorarioComercial(new Date('2026-12-21T12:00:00Z')), 'segunda 9h: aberto')
check(!dentroDoHorarioComercial(new Date('2026-12-21T10:59:00Z')), 'segunda 7h59: fechado')
check(!dentroDoHorarioComercial(new Date('2026-12-21T21:00:00Z')), 'segunda 18h: fechado')
check(dentroDoHorarioComercial(new Date('2026-12-26T14:59:00Z')), 'sábado 11h59: aberto')
check(!dentroDoHorarioComercial(new Date('2026-12-26T15:00:00Z')), 'sábado meio-dia: fechado')
check(!dentroDoHorarioComercial(new Date('2026-12-27T14:00:00Z')), 'domingo: fechado')
eq(inicioDoDia(new Date('2026-12-21T12:00:00Z')).toISOString(), '2026-12-21T03:00:00.000Z', 'meia-noite de Brasília')
eq(inicioDoDia(new Date('2026-12-22T02:30:00Z')).toISOString(), '2026-12-21T03:00:00.000Z',
  '23h30 em Brasília ainda é o mesmo dia (já é amanhã em UTC)')

console.log('--- telefone da lista ---')
eq(normalizarTelefone('(46) 99999-0016'), '5546999990016', 'com máscara')
eq(normalizarTelefone('046999990016'), '5546999990016', 'com zero na frente')
eq(normalizarTelefone('+55 46 99999-0016'), '5546999990016', 'com DDI')
eq(normalizarTelefone('4632220016'), '554632220016', 'fixo')
eq(normalizarTelefone('99990016'), null, 'sem DDD')
eq(normalizarTelefone('(10) 9999-0016'), null, 'DDD inválido (10)')
eq(normalizarTelefone('abc'), null, 'texto')

console.log('--- ler a lista ---')
{
  const r = lerListaDeContatos('nome;telefone\nMaria;(46) 99999-0016\nJoão;46 98888-0017\nMaria;46999990016\nSem número;123')
  eq(r.contatos, [
    { telefone: '5546999990016', nome: 'Maria' },
    { telefone: '5546988880017', nome: 'João' },
  ], 'cabeçalho, ponto e vírgula, repetido fora')
  eq(r.invalidas, 1, 'conta a linha inválida (não o cabeçalho)')
  eq(r.repetidos, 1, 'conta o repetido')
}
{
  const r = lerListaDeContatos('46999990016,Ana\n46988880017,Bia')
  eq(r.contatos, [
    { telefone: '5546999990016', nome: 'Ana' },
    { telefone: '5546988880017', nome: 'Bia' },
  ], 'sem cabeçalho, telefone na primeira coluna')
}
{
  const r = lerListaDeContatos('46999990016\n46988880017\n')
  eq(r.contatos.map((c) => c.nome), [null, null], 'só telefones: sem nome')
}
eq(lerListaDeContatos('').contatos, [], 'lista vazia')
eq(lerListaDeContatos('"Carla"\t"(46) 99999-0016"').contatos, [{ telefone: '5546999990016', nome: 'Carla' }],
  'tab e aspas')

console.log('--- pedido de SAIR ---')
check(ehPedidoDeSaida('SAIR'), '"SAIR"')
check(ehPedidoDeSaida('Sair.'), '"Sair."')
check(ehPedidoDeSaida('não quero mais'), '"não quero mais"')
check(ehPedidoDeSaida('Me tira da lista!! 😡'), 'com pontuação e emoji')
check(!ehPedidoDeSaida('vou sair agora, falo depois'), '"vou sair agora, falo depois" não é pedido')
check(!ehPedidoDeSaida('Quero saber o preço'), 'pergunta comum não é pedido')
check(!ehPedidoDeSaida(''), 'vazio')
check(!ehPedidoDeSaida(null), 'null')

console.log('--- a mesma pessoa uma vez só ---')
eq(chaveDoTelefone('5546999990016'), chaveDoTelefone('554699990016'), 'com e sem o nono dígito: a mesma chave')
check(chaveDoTelefone('554632200016') !== chaveDoTelefone('5546932200016'), 'fixo não casa com número de 9 na frente')
eq(chaveDoTelefone('5546999990016') === chaveDoTelefone('5547999990016'), false, 'DDD diferente é outra pessoa')
eq(semTelefoneRepetido([{ id: 1, numero: '554699990016' }, { id: 2, numero: '5546999990016' }, { id: 3, numero: '5546988880017' }])
  .map((l) => l.id), [1, 3], 'duas conversas da mesma pessoa: fica a primeira')
{
  const r = lerListaDeContatos('(46) 99999-0016;Maria\n(46) 9999-0016;Maria')
  eq([r.contatos.length, r.repetidos], [1, 1], 'lista importada: com e sem o 9 conta como repetido')
}

console.log(falhas ? `\n${falhas} FALHA(S)` : '\nTudo certo.')
process.exit(falhas ? 1 : 0)
