// Regras puras das campanhas (a mesma mensagem para vários contatos).
//
// JavaScript puro pelo mesmo motivo de `regras.js`: a tela, as Edge Functions
// (`wa-campanha`, `wa-relogio`, `wa-webhook`) e o teste
// (scripts/testar-campanhas.mjs) usam o MESMO arquivo.
//
// POR QUE TANTO CUIDADO: o WhatsApp bane o número que dispara muitas mensagens
// iguais e rápidas. As regras que seguram isso — espera sorteada de no mínimo
// 30 s, limite diário, versões diferentes do texto, rodapé de saída — moram
// aqui, testadas, e não espalhadas pela tela.

import { FUSO_BRASILIA, deslocamentoMinutos } from './regras.js'

export const LIMITE_VERSOES = 3
export const LIMITE_TEXTO_VERSAO = 1000
export const LIMITE_LISTA = 5000
export const LIMITE_IMAGEM_BYTES = 5 * 1024 * 1024
export const TIPOS_IMAGEM = ['image/jpeg', 'image/png', 'image/webp']
export const INTERVALO_MINIMO_S = 30
export const INTERVALO_MAXIMO_S = 3600
export const FALHAS_PARA_PAUSAR = 5
// Resposta que chega até 7 dias depois do envio conta como resposta à campanha.
export const JANELA_RESPOSTA_MS = 7 * 24 * 60 * 60 * 1000
// SAIR só descadastra quem recebeu campanha nos últimos 30 dias. Um cliente que
// escreve "cancelar" sobre a visita marcada, sem nunca ter recebido campanha,
// não pode ganhar a resposta "você não vai mais receber nossas mensagens".
export const JANELA_SAIDA_MS = 30 * 24 * 60 * 60 * 1000

// O texto com que a campanha nasce. Iniciar exige pelo menos uma versão
// diferente dele: é o que impede de disparar o rascunho sem querer.
export const TEXTO_INICIAL = 'Olá {{nome}}! '

export const RODAPE_SAIDA = '\n\n_Responda SAIR para não receber mais._'
export const CONFIRMACAO_SAIDA =
  'Pronto, você não vai mais receber nossas mensagens de divulgação. Se precisar de algo, é só chamar aqui. 🙂'

export const PADRAO_RITMO = {
  intervaloMin: 30, intervaloMax: 90, limiteDiario: 80, soHorarioComercial: true, rodapeSaida: true,
}

// ---------------------------------------------------------------------------
// O TEXTO
// ---------------------------------------------------------------------------

// Versões que contam: não vazias e diferentes do texto inicial.
export function versoesValidas(versoes) {
  return (Array.isArray(versoes) ? versoes : [])
    .map((v) => String(v ?? '').trim())
    .filter((v) => v && v !== TEXTO_INICIAL.trim())
}

// Sorteia uma das versões. Null se não houver nenhuma.
export function sortearVersao(versoes, sorteio = Math.random) {
  const validas = versoesValidas(versoes)
  if (!validas.length) return null
  return validas[Math.floor(sorteio() * validas.length)] ?? validas[0]
}

// Troca {{nome}} pelo primeiro nome. Sem nome, some junto com a vírgula e o
// espaço antes: "Olá {{nome}}!" vira "Olá!", e não "Olá !".
export function preencher(texto, primeiroNome) {
  return String(texto ?? '')
    .replace(/[ ,]*\{\{\s*nome\s*\}\}/gi, (trecho) =>
      primeiroNome ? trecho.replace(/\{\{\s*nome\s*\}\}/i, primeiroNome) : '')
    .trim()
}

export function montarTexto(versao, nome, comRodape) {
  return preencher(versao, nome) + (comRodape ? RODAPE_SAIDA : '')
}

// A primeira palavra do nome, com só a inicial maiúscula ("MARIA DA SILVA" →
// "Maria"). Null se não houver nome, ou se o "nome" for um telefone.
export function primeiroNome(nome) {
  const palavra = String(nome ?? '').trim().split(/\s+/)[0] ?? ''
  if (!palavra || !/[a-zA-ZÀ-ú]/.test(palavra)) return null
  return palavra.charAt(0).toLocaleUpperCase('pt-BR') + palavra.slice(1).toLocaleLowerCase('pt-BR')
}

// ---------------------------------------------------------------------------
// O RITMO
// ---------------------------------------------------------------------------

// Espera até o próximo envio, sorteada entre min e max. Em ms. Nunca menos de
// 30 s, diga o banco o que disser.
export function proximoIntervalo(minSeg, maxSeg, sorteio = Math.random) {
  const min = Math.max(INTERVALO_MINIMO_S, Number(minSeg) || 0)
  const max = Math.max(min, Number(maxSeg) || 0)
  return Math.round((min + sorteio() * (max - min)) * 1000)
}

// Confere o ritmo pedido. Devolve { erro } ou os valores prontos para gravar.
export function validarRitmo({ intervaloMin, intervaloMax, limiteDiario }) {
  const min = Math.round(Number(intervaloMin))
  const max = Math.round(Number(intervaloMax))
  const limite = Math.round(Number(limiteDiario))
  if (!Number.isFinite(min) || min < INTERVALO_MINIMO_S || min > INTERVALO_MAXIMO_S) {
    return { erro: `O intervalo mínimo vai de ${INTERVALO_MINIMO_S} a ${INTERVALO_MAXIMO_S} segundos.` }
  }
  if (!Number.isFinite(max) || max < min || max > INTERVALO_MAXIMO_S) {
    return { erro: `O intervalo máximo vai do mínimo (${min} s) a ${INTERVALO_MAXIMO_S} segundos.` }
  }
  if (!Number.isFinite(limite) || limite < 1 || limite > 1000) {
    return { erro: 'O limite por dia vai de 1 a 1000 mensagens.' }
  }
  return { intervaloMin: min, intervaloMax: max, limiteDiario: limite }
}

// Confere as versões do texto. Devolve { erro } ou { variacoes }.
export function validarVersoes(versoes) {
  const lista = (Array.isArray(versoes) ? versoes : []).map((v) => String(v ?? ''))
  if (lista.length > LIMITE_VERSOES) return { erro: `No máximo ${LIMITE_VERSOES} versões do texto.` }
  const longa = lista.findIndex((v) => v.length > LIMITE_TEXTO_VERSAO)
  if (longa >= 0) return { erro: `A versão ${longa + 1} passou de ${LIMITE_TEXTO_VERSAO} caracteres.` }
  return { variacoes: lista }
}

// As horas de Brasília (dia da semana e hora) de um instante.
function partesBrasilia(instante) {
  const deslocado = new Date(instante.getTime() + deslocamentoMinutos(instante, FUSO_BRASILIA) * 60000)
  return { diaSemana: deslocado.getUTCDay(), hora: deslocado.getUTCHours() + deslocado.getUTCMinutes() / 60 }
}

// Horário comercial, no horário de Brasília: segunda a sexta das 8h às 18h,
// sábado das 8h ao meio-dia. Domingo, nada.
export const HORARIO_COMERCIAL = 'segunda a sexta, 8h às 18h; sábado, 8h ao meio-dia'

export function dentroDoHorarioComercial(agora = new Date()) {
  const { diaSemana, hora } = partesBrasilia(agora)
  if (diaSemana === 0) return false
  if (diaSemana === 6) return hora >= 8 && hora < 12
  return hora >= 8 && hora < 18
}

// Meia-noite de hoje em Brasília: o limite diário conta por dia de Brasília.
export function inicioDoDia(agora = new Date()) {
  const deslocamento = deslocamentoMinutos(agora, FUSO_BRASILIA) * 60000
  const local = new Date(agora.getTime() + deslocamento)
  local.setUTCHours(0, 0, 0, 0)
  return new Date(local.getTime() - deslocamento)
}

// ---------------------------------------------------------------------------
// A LISTA IMPORTADA
// ---------------------------------------------------------------------------

// "(46) 99999-0016" / "046999990016" / "+55 46 99999-0016" → "5546999990016".
// Inválido → null.
export function normalizarTelefone(bruto) {
  let d = String(bruto ?? '').replace(/\D/g, '').replace(/^0+/, '')
  if (d.length === 10 || d.length === 11) d = `55${d}` // DDD + número, sem DDI: Brasil
  if (!/^\d{12,13}$/.test(d)) return null
  if (d.startsWith('55') && !/^55[1-9][1-9]/.test(d)) return null // DDD de 11 a 99
  return d
}

// O mesmo celular existe com e sem o nono dígito ("5546999990016" e
// "554699990016"), e cada forma pode ter a sua conversa. A chave é igual nas
// duas. Fixo não muda: 9 na frente de fixo é outro número.
export function chaveDoTelefone(numero) {
  const d = String(numero ?? '').replace(/\D/g, '')
  return /^55\d{2}9[6-9]\d{7}$/.test(d) ? d.slice(0, 4) + d.slice(5) : d
}

// Uma linha por pessoa. Fica a primeira de cada telefone: quem chama ordena
// antes, com a conversa mais recente na frente.
export function semTelefoneRepetido(linhas) {
  const vistos = new Set()
  return linhas.filter((l) => {
    const chave = chaveDoTelefone(l.numero)
    if (vistos.has(chave)) return false
    vistos.add(chave)
    return true
  })
}

// Lê a lista colada ou o CSV: separador vírgula, ponto e vírgula ou tab; com ou
// sem cabeçalho. Acha sozinho as colunas: telefone é a que tem mais números
// válidos; nome é a primeira outra com letras.
export function lerListaDeContatos(texto) {
  const linhas = String(texto ?? '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
  if (!linhas.length) return { contatos: [], invalidas: 0, repetidos: 0 }
  const sep = [';', '\t', ','].find((s) => linhas[0].includes(s)) ?? ','
  const celulas = linhas.map((l) => l.split(sep).map((c) => c.trim().replace(/^"|"$/g, '').trim()))

  const colunas = Math.max(...celulas.map((c) => c.length))
  let colTelefone = 0
  let melhor = -1
  for (let i = 0; i < colunas; i++) {
    const validos = celulas.filter((c) => c[i] && normalizarTelefone(c[i])).length
    if (validos > melhor) [melhor, colTelefone] = [validos, i]
  }
  const colNome = [...Array(colunas).keys()]
    .find((i) => i !== colTelefone && celulas.some((c) => /[a-zA-ZÀ-ú]/.test(c[i] ?? '') && !normalizarTelefone(c[i] ?? '')))

  const vistos = new Set()
  const contatos = []
  let invalidas = 0
  let repetidos = 0
  celulas.forEach((c, i) => {
    const telefone = normalizarTelefone(c[colTelefone] ?? '')
    if (!telefone) {
      if (i > 0) invalidas++ // 1ª linha sem número = cabeçalho
      return
    }
    const chave = chaveDoTelefone(telefone)
    if (vistos.has(chave)) { repetidos++; return }
    vistos.add(chave)
    const nome = colNome === undefined ? null : (c[colNome] ?? '').slice(0, 100) || null
    contatos.push({ telefone, nome })
  })
  return { contatos, invalidas, repetidos }
}

// ---------------------------------------------------------------------------
// PEDIDO DE SAIR
// ---------------------------------------------------------------------------
// Só pedidos claros: a mensagem INTEIRA precisa ser um dos pedidos. "Vou sair
// agora, falo depois" não pode descadastrar ninguém.

const PEDIDOS_DE_SAIDA = new Set([
  'sair', 'quero sair', 'parar', 'pare', 'stop', 'cancelar', 'descadastrar',
  'me descadastra', 'me descadastre', 'remover', 'me remove', 'me remova',
  'me tira da lista', 'me tire da lista', 'nao quero mais', 'nao quero receber',
  'nao quero mais receber', 'parar de receber', 'nao envie mais', 'nao mande mais',
])

const normalizarPedido = (texto) =>
  String(texto).normalize('NFD').replace(/[\u0300-\u036f]/g, '') // tira acentos
    .toLowerCase().replace(/[^a-z\s]/g, ' ')                      // tira pontuação e emoji
    .replace(/\s+/g, ' ').trim()

export function ehPedidoDeSaida(texto) {
  if (!texto || String(texto).length > 60) return false
  return PEDIDOS_DE_SAIDA.has(normalizarPedido(texto))
}

// ---------------------------------------------------------------------------
// SITUAÇÕES
// ---------------------------------------------------------------------------

export const ROTULO_STATUS = {
  rascunho: 'Rascunho', enviando: 'Enviando', pausada: 'Pausada', concluida: 'Concluída', cancelada: 'Cancelada',
}
export const ROTULO_DESTINATARIO = {
  pendente: 'Na fila', enviando: 'Enviando', enviada: 'Enviada', erro: 'Erro', ignorado: 'Ignorado',
}

export const podeEditarTexto = (status) => status === 'rascunho' || status === 'pausada'
export const podeTrocarImagem = (status) => status === 'rascunho'
export const podeCancelar = (status) => ['rascunho', 'enviando', 'pausada'].includes(status)
export const podeExcluir = (status) => status === 'rascunho' || status === 'cancelada'
