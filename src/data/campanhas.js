// Campanhas: a mesma mensagem para vários contatos (migração 038).
//
// O navegador só LÊ as tabelas. Criar, editar, iniciar, pausar e cancelar
// passam pela Edge Function `wa-campanha`, que confere tudo no servidor; quem
// envia, uma mensagem por vez, é o relógio (`wa-relogio`). Por isso aqui não há
// cache: cada tela lê o que precisa, e o Realtime avisa quando algo muda.

import { supabase } from '../lib/supabaseClient.js'
import { BUCKET_WHATSAPP } from '../lib/imagem.js'
import { variantesBR } from '../lib/telefone.js'
import { negocioAberto } from '../lib/funis.js'
import { semTelefoneRepetido } from '../../supabase/functions/_compartilhado/campanhas.js'
import { clientes, conversasRecentes, negociosDaConversa } from './repository.js'

const snakeParaCamel = (s) => s.replace(/_([a-z])/g, (_, l) => l.toUpperCase())
const paraApp = (linha) =>
  Object.fromEntries(Object.entries(linha).map(([k, v]) => [snakeParaCamel(k), v]))

// O motivo real que a Edge Function devolveu, em vez do "non-2xx" genérico.
async function motivoDaFuncao(error, padrao) {
  try {
    const corpo = await error.context?.json?.()
    return corpo?.erro || corpo?.detalhe || error.message || padrao
  } catch {
    return error.message || padrao
  }
}

async function chamar(corpo, padrao) {
  const { data, error } = await supabase.functions.invoke('wa-campanha', { body: corpo })
  if (error) throw new Error(await motivoDaFuncao(error, padrao))
  return data
}

// Lê tudo, de mil em mil: o Supabase corta em 1000 linhas sem avisar.
async function lerTudo(montar) {
  const todas = []
  for (let de = 0; ; de += 1000) {
    const { data, error } = await montar(de, de + 999)
    if (error) throw error
    todas.push(...data)
    if (data.length < 1000) return todas
  }
}

// ---------------------------------------------------------------------------
// LEITURA
// ---------------------------------------------------------------------------

export async function carregarCampanhas() {
  const { data, error } = await supabase
    .from('campanhas').select('*').order('criado_em', { ascending: false })
  if (error) throw error
  return data.map(paraApp)
}

export async function carregarCampanha(id) {
  const { data, error } = await supabase.from('campanhas').select('*').eq('id', id).maybeSingle()
  if (error) throw error
  return data ? paraApp(data) : null
}

// Os destinatários, com o status da mensagem que saiu (entregue, lida).
export async function carregarDestinatarios(campanhaId) {
  const linhas = await lerTudo((de, ate) => supabase
    .from('campanha_destinatarios')
    .select('id, numero, nome, status, erro, mensagem_id, enviado_em, respondido_em, conversa_id, criado_em')
    .eq('campanha_id', campanhaId)
    .order('criado_em', { ascending: true })
    .order('id', { ascending: true })
    .range(de, ate))

  const ids = linhas.map((l) => l.mensagem_id).filter(Boolean)
  const statusDa = new Map()
  for (let i = 0; i < ids.length; i += 200) {
    const { data } = await supabase.from('mensagens').select('id, status').in('id', ids.slice(i, i + 200))
    for (const m of data ?? []) statusDa.set(m.id, m.status)
  }
  return linhas.map((l) => ({ ...paraApp(l), statusMensagem: statusDa.get(l.mensagem_id) ?? '' }))
}

// Quantos de cada, para a lista de campanhas.
export async function resumoDosDestinatarios(campanhaIds) {
  const resumo = new Map(campanhaIds.map((id) => [id, { total: 0, enviadas: 0, faltam: 0 }]))
  for (let i = 0; i < campanhaIds.length; i += 50) {
    const linhas = await lerTudo((de, ate) => supabase
      .from('campanha_destinatarios').select('campanha_id, status')
      .in('campanha_id', campanhaIds.slice(i, i + 50))
      .order('id').range(de, ate))
    for (const l of linhas) {
      const r = resumo.get(l.campanha_id)
      if (!r) continue
      r.total++
      if (l.status === 'enviada') r.enviadas++
      if (l.status === 'pendente' || l.status === 'enviando') r.faltam++
    }
  }
  return resumo
}

// Os números do andamento.
export function contarAndamento(destinatarios) {
  const n = { faltam: 0, enviadas: 0, entregues: 0, lidas: 0, responderam: 0, erros: 0, ignorados: 0 }
  for (const d of destinatarios) {
    if (d.status === 'pendente' || d.status === 'enviando') n.faltam++
    if (d.status === 'enviada') n.enviadas++
    if (d.status === 'erro') n.erros++
    if (d.status === 'ignorado') n.ignorados++
    if (d.respondidoEm) n.responderam++
    if (d.statusMensagem === 'entregue' || d.statusMensagem === 'lida') n.entregues++
    if (d.statusMensagem === 'lida') n.lidas++
  }
  return n
}

// Avisa quando a campanha ou os destinatários dela mudam. Devolve a função de
// desligar. `campanhaId` vazio = qualquer campanha (a lista).
export function assinarCampanhas(campanhaId, aoMudar) {
  const filtroCampanha = campanhaId ? { filter: `id=eq.${campanhaId}` } : {}
  const filtroDestinatarios = campanhaId ? { filter: `campanha_id=eq.${campanhaId}` } : {}
  const canal = supabase
    .channel(`campanhas-${crypto.randomUUID()}`)
    .on('postgres_changes', { event: '*', schema: 'public', table: 'campanhas', ...filtroCampanha }, () => aoMudar?.())
    .on('postgres_changes', { event: '*', schema: 'public', table: 'campanha_destinatarios', ...filtroDestinatarios },
      () => aoMudar?.())
    .subscribe()
  return () => supabase.removeChannel(canal)
}

// ---------------------------------------------------------------------------
// O PÚBLICO A PARTIR DAS CONVERSAS
// ---------------------------------------------------------------------------

// Quem pediu SAIR (todos os números). As duas formas de cada celular.
export async function carregarDescadastros() {
  const linhas = await lerTudo((de, ate) =>
    supabase.from('whatsapp_descadastros').select('numero').order('numero').range(de, ate))
  return new Set(linhas.flatMap((l) => variantesBR(l.numero)))
}

// A situação dos negócios do contato: 'aberto' se algum está andando; senão a
// do mais recente ('ganho' ou 'perdido'); 'sem' se nunca houve negócio.
function situacaoDosNegocios(negocios) {
  if (!negocios.length) return 'sem'
  if (negocios.some(negocioAberto)) return 'aberto'
  const ultimo = [...negocios].sort((a, b) => String(b.criadoEm || '').localeCompare(String(a.criadoEm || '')))[0]
  return ultimo.etapa === 'ganho' ? 'ganho' : 'perdido'
}

export const nomeDaConversa = (c) => clientes.get(c.clienteId)?.nome || c.nomeWhatsapp || ''

// As conversas do número que entram na campanha com estes filtros:
//   vinculo:   'todos' | 'clientes' (com cadastro) | 'leads' (sem cadastro)
//   situacao:  'todas' | 'aberto' | 'ganho' | 'perdido' | 'sem'
//   funilId / etapa: só quem tem negócio naquele funil (e naquela etapa)
//   dias:      conversou nos últimos N dias (vazio = qualquer época)
// Ficam de fora: descadastrados, arquivadas e conversas sem telefone (LID).
// Quem tem duas conversas (com e sem o nono dígito) entra uma vez só, pela mais
// recente — `conversasRecentes` já vem nessa ordem.
export function publicoDasConversas(instancia, filtros, descadastrados) {
  const { vinculo = 'todos', situacao = 'todas', funilId = '', etapa = '', dias = '' } = filtros
  const desde = Number(dias) > 0 ? Date.now() - Number(dias) * 24 * 60 * 60 * 1000 : null
  return semTelefoneRepetido(conversasRecentes({ instancia }).filter((c) => {
    if (!/^\d{12,13}$/.test(c.numero || '')) return false
    if (variantesBR(c.numero).some((v) => descadastrados?.has(v))) return false
    if (vinculo === 'clientes' && !c.clienteId) return false
    if (vinculo === 'leads' && c.clienteId) return false
    if (desde && !(c.ultimaEm && new Date(c.ultimaEm).getTime() >= desde)) return false
    if (situacao !== 'todas' || funilId) {
      const negocios = negociosDaConversa(c)
      if (situacao !== 'todas' && situacaoDosNegocios(negocios) !== situacao) return false
      if (funilId && !negocios.some((o) => o.funilId === funilId && (!etapa || o.etapa === etapa))) return false
    }
    return true
  }))
}

// ---------------------------------------------------------------------------
// AÇÕES (todas pela `wa-campanha`)
// ---------------------------------------------------------------------------

export const criarCampanha = (corpo) => chamar({ acao: 'criar', ...corpo }, 'não foi possível criar a campanha')

export async function salvarCampanha(id, campos) {
  const data = await chamar({ acao: 'salvar', id, ...campos }, 'não foi possível salvar')
  return paraApp(data.campanha)
}

// iniciar | pausar | retomar | cancelar | excluir
export async function controlarCampanha(id, acao) {
  const data = await chamar({ acao, id }, 'não foi possível agora')
  return data?.campanha ? paraApp(data.campanha) : null
}

// A foto: a função dá um endereço que só vale para aquele caminho, o navegador
// sobe direto para o bucket, e a função confere e grava na campanha.
export async function trocarImagemCampanha(id, arquivo) {
  const lugar = await chamar({
    acao: 'preparar_imagem', id, nome: arquivo.name, tamanho: arquivo.size, mime: arquivo.type,
  }, 'não foi possível enviar a foto')
  const { error } = await supabase.storage.from(BUCKET_WHATSAPP).uploadToSignedUrl(lugar.caminho, lugar.token, arquivo)
  if (error) throw new Error(`A foto não subiu: ${error.message}`)
  const data = await chamar({ acao: 'definir_imagem', id, caminho: lugar.caminho, nome: arquivo.name },
    'não foi possível guardar a foto')
  return paraApp(data.campanha)
}

export async function tirarImagemCampanha(id) {
  const data = await chamar({ acao: 'definir_imagem', id, caminho: null }, 'não foi possível tirar a foto')
  return paraApp(data.campanha)
}
