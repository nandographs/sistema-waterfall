// Teste das regras das mensagens agendadas (supabase/functions/_compartilhado/regras.js).
// Não toca no banco nem na rede. Uso: node scripts/testar-agendadas.mjs
//
// O erro que estes testes pegam é o de fuso: agendar "14:00" e a mensagem sair
// às 11:00 ou às 17:00. Não quebra nada na tela — o cliente só recebe na hora
// errada, e ninguém percebe até reclamar.

import {
  brasiliaParaUtc, formatarBrasilia, deslocamentoMinutos, paraCampoBrasilia, proximaHoraCheia,
  validarAgendamento, atrasadaDemais, finalDoNumero, MOTIVO_ATRASO,
} from '../supabase/functions/_compartilhado/regras.js'

let falhas = 0
const check = (cond, msg) => {
  console.log(`${cond ? 'ok ' : 'FALHOU'} ${msg}`)
  if (!cond) falhas++
}
const eq = (a, b, msg) => check(
  JSON.stringify(a) === JSON.stringify(b),
  `${msg}${JSON.stringify(a) === JSON.stringify(b) ? '' : ` — esperado ${JSON.stringify(b)}, veio ${JSON.stringify(a)}`}`,
)

console.log('--- Brasília → UTC ---')
eq(brasiliaParaUtc('2026-11-27T14:30')?.toISOString(), '2026-11-27T17:30:00.000Z', '14:30 em Brasília = 17:30 UTC')
eq(brasiliaParaUtc('2026-11-27T23:00')?.toISOString(), '2026-11-28T02:00:00.000Z', '23:00 vira o dia seguinte em UTC')
eq(brasiliaParaUtc('2026-01-01T00:00')?.toISOString(), '2026-01-01T03:00:00.000Z', 'meia-noite do ano novo')
eq(brasiliaParaUtc('2026-11-27 08:05')?.toISOString(), '2026-11-27T11:05:00.000Z', 'aceita espaço no lugar do T')
eq(deslocamentoMinutos(new Date('2026-06-15T12:00:00Z')), -180, 'Brasília é UTC-3 no inverno')
eq(deslocamentoMinutos(new Date('2026-12-15T12:00:00Z')), -180, 'e no verão também (sem horário de verão)')

console.log('--- datas que não existem ---')
eq(brasiliaParaUtc('2026-02-30T10:00'), null, '30 de fevereiro não vira 2 de março')
eq(brasiliaParaUtc('2026-13-01T10:00'), null, 'mês 13')
eq(brasiliaParaUtc('2026-11-27T24:00'), null, 'hora 24')
eq(brasiliaParaUtc(''), null, 'vazio')
eq(brasiliaParaUtc('amanhã às 10'), null, 'texto solto')

console.log('--- UTC → Brasília, para a tela ---')
eq(formatarBrasilia('2026-11-27T17:30:00Z'), '27/11 14:30', 'mostra no horário de Brasília')
eq(formatarBrasilia('2026-11-28T02:59:00Z'), '27/11 23:59', 'não pula o dia antes da hora')

console.log('--- o campo já vem preenchido com a próxima hora cheia ---')
eq(paraCampoBrasilia('2026-11-27T17:30:00Z'), '2026-11-27T14:30', 'UTC → formato do campo, em Brasília')
eq(proximaHoraCheia(new Date('2026-11-27T13:20:00Z')), '2026-11-27T11:00', 'às 10:20, 11:00')
eq(proximaHoraCheia(new Date('2026-11-28T02:40:00Z')), '2026-11-28T00:00', 'às 23:40, meia-noite do dia seguinte')
eq(proximaHoraCheia(new Date('2026-11-27T13:00:00Z')), '2026-11-27T11:00', 'às 10:00 em ponto, 11:00 (nunca a hora atual)')
eq(brasiliaParaUtc(paraCampoBrasilia('2026-11-27T17:30:00Z'))?.toISOString(), '2026-11-27T17:30:00.000Z', 'ida e volta dá o mesmo instante')

console.log('--- validar o agendamento ---')
const agora = new Date('2026-11-27T13:00:00Z') // 10:00 em Brasília
eq(validarAgendamento({ texto: '   ', quando: '2026-11-27T11:00' }, agora).erro,
  'Escreva a mensagem antes de agendar.', 'texto vazio')
check(!!validarAgendamento({ texto: 'a'.repeat(4097), quando: '2026-11-27T11:00' }, agora).erro, 'mais de 4096 caracteres é recusado')
check(!validarAgendamento({ texto: 'a'.repeat(4096), quando: '2026-11-27T11:00' }, agora).erro, '4096 exatos passa')
eq(validarAgendamento({ texto: 'oi', quando: '2026-11-27T10:00' }, agora).erro,
  'Escolha um horário pelo menos 1 minuto no futuro.', 'agora mesmo é recusado')
eq(validarAgendamento({ texto: 'oi', quando: '2026-11-27T09:00' }, agora).erro,
  'Escolha um horário pelo menos 1 minuto no futuro.', 'no passado é recusado')
eq(validarAgendamento({ texto: 'oi', quando: '2026-11-27T10:01' }, agora).enviarEm?.toISOString(),
  '2026-11-27T13:01:00.000Z', '1 minuto no futuro passa, já em UTC')
eq(validarAgendamento({ texto: '  bom dia  ', quando: '2026-11-27T11:00' }, agora).texto,
  'bom dia', 'tira os espaços das pontas')
check(!!validarAgendamento({ texto: 'oi', quando: '' }, agora).erro, 'sem data é recusado')

console.log('--- 12 horas de atraso ---')
check(!atrasadaDemais('2026-11-27T01:00:00Z', agora), '12 h exatas ainda sai')
check(atrasadaDemais('2026-11-27T00:59:00Z', agora), '12 h e 1 min não sai')
check(MOTIVO_ATRASO.includes('12 h'), 'o motivo diz o porquê')

console.log('--- log sem número inteiro ---')
eq(finalDoNumero('5546999990016'), '…0016', 'só os 4 últimos dígitos')
eq(finalDoNumero(''), '…', 'sem número')

console.log(falhas ? `\n${falhas} FALHA(S)` : '\nTudo certo.')
process.exit(falhas ? 1 : 0)
