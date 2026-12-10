// Regras puras das automações do WhatsApp (agendadas e, depois, campanhas).
//
// JavaScript puro, sem Deno nem Supabase, DE PROPÓSITO: o mesmo arquivo é usado
// pelas Edge Functions (Deno importa .js sem problema) e pelos testes em
// scripts/ (Node). Assim a regra testada é exatamente a regra que roda — não
// uma cópia que pode ficar para trás, como aconteceria com um telefone.js e um
// telefone.ts separados.

export const FUSO_BRASILIA = 'America/Sao_Paulo'

// ---------------------------------------------------------------------------
// HORÁRIO DE BRASÍLIA ↔ UTC
// ---------------------------------------------------------------------------
// O Brasil não tem horário de verão desde 2019, então hoje é sempre UTC-3. Mesmo
// assim a conta pergunta ao Intl qual é a diferença naquela data: se o horário
// de verão voltar por decreto, nada aqui precisa mudar.

// Quantos minutos o fuso está à frente do UTC naquele instante (Brasília: -180).
export function deslocamentoMinutos(instante, fuso = FUSO_BRASILIA) {
  const partes = {}
  for (const p of new Intl.DateTimeFormat('en-US', {
    timeZone: fuso, hourCycle: 'h23',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(instante)) partes[p.type] = p.value
  const comoUtc = Date.UTC(
    Number(partes.year), Number(partes.month) - 1, Number(partes.day),
    Number(partes.hour), Number(partes.minute), Number(partes.second),
  )
  return Math.round((comoUtc - Math.floor(instante.getTime() / 1000) * 1000) / 60000)
}

// "2026-11-27T14:30" (como o <input type="datetime-local"> devolve), lido como
// horário de Brasília → o instante em UTC. Null se o texto não for uma data
// válida ("2026-02-30T10:00" não existe e não vira 2 de março).
export function brasiliaParaUtc(texto, fuso = FUSO_BRASILIA) {
  const m = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::\d{2})?$/.exec(String(texto ?? '').trim())
  if (!m) return null
  const [ano, mes, dia, hora, minuto] = m.slice(1).map(Number)
  if (mes < 1 || mes > 12 || hora > 23 || minuto > 59) return null
  const base = Date.UTC(ano, mes - 1, dia, hora, minuto)
  const conferida = new Date(base)
  if (conferida.getUTCDate() !== dia || conferida.getUTCMonth() !== mes - 1) return null

  // Primeiro chute com a diferença daquele dia; depois confere no instante
  // encontrado (só importa na madrugada em que um horário de verão começasse).
  let instante = base - deslocamentoMinutos(new Date(base), fuso) * 60000
  const segunda = deslocamentoMinutos(new Date(instante), fuso)
  instante = base - segunda * 60000
  return new Date(instante)
}

// O instante, escrito no horário de Brasília: "27/11 14:30".
export function formatarBrasilia(instante, fuso = FUSO_BRASILIA) {
  const partes = {}
  for (const p of new Intl.DateTimeFormat('pt-BR', {
    timeZone: fuso, hourCycle: 'h23',
    day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit',
  }).formatToParts(new Date(instante))) partes[p.type] = p.value
  return `${partes.day}/${partes.month} ${partes.hour}:${partes.minute}`
}

// O instante no formato do <input type="datetime-local">, em Brasília:
// "2026-11-27T14:30". É o contrário de brasiliaParaUtc.
export function paraCampoBrasilia(instante, fuso = FUSO_BRASILIA) {
  const partes = {}
  for (const p of new Intl.DateTimeFormat('en-US', {
    timeZone: fuso, hourCycle: 'h23',
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
  }).formatToParts(new Date(instante))) partes[p.type] = p.value
  return `${partes.year}-${partes.month}-${partes.day}T${partes.hour}:${partes.minute}`
}

// A próxima hora cheia em Brasília, para o campo já vir preenchido: às 10:20,
// "11:00"; às 23:40, "00:00" do dia seguinte. (Brasília tem só horas inteiras
// de diferença do UTC, então zerar os minutos em UTC é zerar em Brasília.)
export function proximaHoraCheia(agora = new Date()) {
  const hora = 60 * 60 * 1000
  return paraCampoBrasilia(Math.floor(agora.getTime() / hora) * hora + hora)
}

// ---------------------------------------------------------------------------
// MENSAGEM AGENDADA
// ---------------------------------------------------------------------------

export const LIMITE_TEXTO = 4096
export const ANTECEDENCIA_MINIMA_MS = 60 * 1000
// Passou disto do horário marcado (o servidor ficou fora do ar, por exemplo), a
// mensagem NÃO sai: um "bom dia" chegando às 22h atrapalha mais do que ajuda.
export const ATRASO_MAXIMO_MS = 12 * 60 * 60 * 1000
export const MOTIVO_ATRASO = 'Não saiu no horário (mais de 12 h de atraso).'

// Confere o pedido de agendamento. Devolve { erro } ou { texto, enviarEm }.
export function validarAgendamento({ texto, quando }, agora = new Date()) {
  const limpo = String(texto ?? '').trim()
  if (!limpo) return { erro: 'Escreva a mensagem antes de agendar.' }
  if (limpo.length > LIMITE_TEXTO) {
    return { erro: `A mensagem passou de ${LIMITE_TEXTO} caracteres. Encurte antes de agendar.` }
  }
  const enviarEm = brasiliaParaUtc(quando)
  if (!enviarEm) return { erro: 'Escolha o dia e a hora do envio.' }
  if (enviarEm.getTime() - agora.getTime() < ANTECEDENCIA_MINIMA_MS) {
    return { erro: 'Escolha um horário pelo menos 1 minuto no futuro.' }
  }
  return { texto: limpo, enviarEm }
}

export function atrasadaDemais(enviarEm, agora = new Date()) {
  return agora.getTime() - new Date(enviarEm).getTime() > ATRASO_MAXIMO_MS
}

// ---------------------------------------------------------------------------
// LOG SEM DADO PESSOAL (LGPD)
// ---------------------------------------------------------------------------
// Log nunca leva o texto da mensagem nem o número inteiro: "…0016".
export function finalDoNumero(numero) {
  const digitos = String(numero ?? '').replace(/\D/g, '')
  return digitos ? `…${digitos.slice(-4)}` : '…'
}
