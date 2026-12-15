// O envio pelo WhatsApp (texto, foto, vídeo, áudio, documento): o mesmo caminho
// para todo mundo.
//
// Quem chama: `wa-enviar` (a pessoa apertou Enviar na tela) e o relógio
// (`wa-relogio`: mensagens agendadas e, depois, campanhas). Antes, este código
// morava dentro da `wa-enviar`. Ficou aqui para que a mensagem automática
// saia EXATAMENTE como a manual: mesma conversa garantida antes do envio, mesmo
// registro no histórico, mesmo tratamento do eco do webhook.
//
// O QUE ESTA FUNÇÃO NÃO FAZ: decidir se quem pediu pode usar o número. Isso é
// de quem chama. A `wa-enviar` confere o usuário logado; o relógio confia no
// que já foi conferido quando a mensagem foi agendada.
//
// `banco`: o cliente do Supabase com que gravar. A `wa-enviar` passa o do
// usuário (o RLS continua valendo); o relógio passa o da service_role, porque
// roda sem ninguém logado.

import { chamarEvolution } from './evolution.ts'
import type { Instancia } from './instancias.ts'
import { previaDe } from './conteudo.ts'
import { TIPO_NA_EVOLUTION } from './anexos.js'

// A Evolution baixa o arquivo, converte (áudio) e sobe para o WhatsApp antes de
// responder. Os 20 s de um texto cortariam um vídeo no meio — e ele sairia
// mesmo assim, com a tela dizendo que falhou.
const LIMITE_ANEXO_MS = 120_000

export type Anexo = {
  tipo: 'imagem' | 'video' | 'audio' | 'documento'
  caminho: string   // no bucket `whatsapp-midia`
  nome: string      // o nome que aparece para quem recebe um documento
  url: string       // endereço temporário, de onde a Evolution baixa
}

export type PedidoDeEnvio = {
  banco: any
  instancia: Instancia
  numero: string               // E.164, já normalizado por quem chama
  conversaId?: string | null   // se já se sabe; senão, acha ou cria
  clienteId?: string | null    // só para a conversa nova nascer vinculada
  texto: string                // com anexo, é a legenda (pode ser vazia)
  anexo?: Anexo | null
  oportunidadeId?: string | null
  enviadoPor?: string | null
  // Vazio = mandada por uma pessoa. 'agendada' e 'campanha' = saiu sozinha.
  automacao?: 'agendada' | 'campanha' | null
}

export type ResultadoDoEnvio =
  // Saiu e foi gravada.
  | { situacao: 'enviada'; conversaId: string; mensagemId: string; waMessageId: string | null }
  // Saiu, mas não entrou no histórico.
  | { situacao: 'enviada_sem_registro'; conversaId: string; waMessageId: string | null; detalhe: string }
  // A Evolution recusou. A mensagem fica gravada como 'falhou', com o motivo.
  | { situacao: 'recusada'; conversaId: string; mensagemId: string | null; detalhe: string }
  // Nem chegou a tentar (não deu para abrir a conversa).
  | { situacao: 'sem_conversa'; detalhe: string }

// O motivo legível de uma resposta da Evolution.
export function motivo(corpo: any): string {
  if (corpo == null) return ''
  if (typeof corpo === 'string') return corpo
  const texto = corpo.message ?? corpo.error
  return typeof texto === 'string' ? texto : JSON.stringify(corpo)
}

// Acha a conversa deste número, ou abre uma.
export async function garantirConversa(
  { banco, instancia, numero, conversaId, clienteId }:
  Pick<PedidoDeEnvio, 'banco' | 'instancia' | 'numero' | 'conversaId' | 'clienteId'>,
): Promise<{ conversaId?: string; falha?: string }> {
  if (conversaId) return { conversaId }

  const { data: existente } = await banco
    .from('conversas').select('id').eq('instancia', instancia.instancia).eq('numero', numero).maybeSingle()
  if (existente) return { conversaId: existente.id }

  const { data: criada, error } = await banco
    .from('conversas')
    .insert({ numero, cliente_id: clienteId ?? null, instancia: instancia.instancia })
    .select('id').single()
  if (error) return { falha: `não foi possível abrir a conversa: ${error.message}` }
  return { conversaId: criada.id }
}

export async function enviarMensagem(pedido: PedidoDeEnvio): Promise<ResultadoDoEnvio> {
  const { banco, instancia, numero, texto } = pedido
  const anexo = pedido.anexo ?? null

  // 1. Garantir a conversa ANTES de enviar. Se a mensagem sair e a gravação
  // falhar, o cliente recebe algo que não está no seu histórico — o pior dos
  // dois mundos. Criando antes, o registro sempre existe.
  const { conversaId, falha } = await garantirConversa(pedido)
  if (!conversaId) return { situacao: 'sem_conversa', detalhe: falha ?? 'não foi possível abrir a conversa' }

  // 2. Enviar. `POST /send/text` com { number, text }, ou `POST /send/media` com
  // { number, url, type, caption, filename } — a instância vem do token, não do
  // caminho (ver evolution.ts).
  const resposta = anexo
    ? await chamarEvolution('/send/media', {
        metodo: 'POST',
        token: instancia.token,
        limiteMs: LIMITE_ANEXO_MS,
        corpo: {
          number: numero,
          url: anexo.url,
          type: TIPO_NA_EVOLUTION[anexo.tipo],
          caption: texto,
          filename: anexo.nome,
        },
      })
    : await chamarEvolution('/send/text', {
        metodo: 'POST',
        token: instancia.token,
        corpo: { number: numero, text: texto },
      })

  // O id que a Evolution devolve é o mesmo que voltará pelo webhook. Gravá-lo
  // aqui é o que evita a mensagem aparecer duas vezes: quando o evento chegar,
  // o unique do wa_message_id reconhece que ela já existe.
  const waId: string | null =
    resposta.corpo?.data?.Info?.ID ??
    resposta.corpo?.data?.id ??
    resposta.corpo?.id ??
    null

  const registro = {
    conversa_id: conversaId,
    wa_message_id: waId,
    direcao: 'saida',
    tipo: anexo?.tipo ?? 'texto',
    texto,
    midia_path: anexo?.caminho ?? null,
    midia_nome: anexo?.nome ?? null,
    status: resposta.ok ? 'enviada' : 'falhou',
    // Guarda o motivo real da falha, e não um "erro ao enviar" genérico: sem
    // isso, descobrir que o número não existe no WhatsApp vira adivinhação.
    // A Evolution às vezes responde { error: '...' } sem `message` — String() de
    // um objeto gravava "[object Object]" e escondia justamente o motivo.
    erro: resposta.ok
      ? null
      : anexo && resposta.status === 504
        // Não respondeu a tempo não é "não saiu": sem este aviso, a pessoa manda
        // de novo e o cliente recebe o mesmo vídeo duas vezes.
        ? 'O WhatsApp demorou para confirmar. Confira no celular se o arquivo chegou antes de mandar de novo.'
        : motivo(resposta.corpo).slice(0, 500),
    oportunidade_id: pedido.oportunidadeId ?? null,
    enviado_por: pedido.enviadoPor ?? null,
    automacao: pedido.automacao ?? null,
    ocorrido_em: new Date().toISOString(),
  }

  let { data: mensagem, error: falhaGravacao } = await banco
    .from('mensagens').insert(registro).select('id').single()

  // O eco chegou primeiro. A Evolution dispara o evento SendMessage assim que a
  // mensagem sai — às vezes antes de esta função receber a resposta — e o
  // webhook grava a linha sem saber quem enviou, de qual negociação, nem que
  // foi automática. Aqui ela é completada, em vez de o envio aparecer como
  // "não gravado".
  if (falhaGravacao?.code === '23505' && waId) {
    const completada = await banco
      .from('mensagens')
      .update({
        enviado_por: registro.enviado_por,
        oportunidade_id: registro.oportunidade_id,
        automacao: registro.automacao,
        // O webhook baixa a mídia do eco por conta própria. Já temos o arquivo:
        // apontar para ele mostra a foto na hora, sem esperar esse download.
        ...(anexo ? { midia_path: registro.midia_path, midia_nome: registro.midia_nome } : {}),
      })
      .eq('conversa_id', conversaId)
      .eq('wa_message_id', waId)
      .select('id').single()
    mensagem = completada.data
    falhaGravacao = completada.error
  }

  if (!resposta.ok) {
    return { situacao: 'recusada', conversaId, mensagemId: mensagem?.id ?? null, detalhe: registro.erro ?? '' }
  }

  await banco.from('conversas').update({
    ultima_em: registro.ocorrido_em,
    ultima_previa: previaDe(texto, registro.tipo),
  }).eq('id', conversaId)

  if (falhaGravacao || !mensagem) {
    return {
      situacao: 'enviada_sem_registro',
      conversaId,
      waMessageId: waId,
      detalhe: falhaGravacao?.message ?? 'sem retorno do banco',
    }
  }

  return { situacao: 'enviada', conversaId, mensagemId: mensagem.id, waMessageId: waId }
}
