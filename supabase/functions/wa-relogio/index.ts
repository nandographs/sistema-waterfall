// O relógio: a tarefa que roda sozinha a cada 30 segundos.
//
// QUEM CHAMA: o pg_cron, de dentro do banco (migração 037), com um segredo no
// header `x-relogio-token`. Não há ninguém logado — por isso `verify_jwt =
// false` no config.toml, e a porta é trancada pelo segredo, conferido logo na
// primeira coisa que a função faz. O segredo mora no Vault do banco, e não nos
// `supabase secrets`: assim ele existe num lugar só, e ninguém precisa copiá-lo.
//
// O QUE FAZ A CADA VOLTA:
//   1. mensagens agendadas cuja hora chegou (até 20 por volta);
//   2. (passo 8) o motor das campanhas — no máximo 1 envio por volta.
//
// A REGRA QUE MANDA: o banco é quem sabe o que falta. Esta função não guarda
// nada de uma volta para a outra. Se ela cair no meio, a próxima volta encontra
// as linhas onde ficaram e continua dali.
//
// NUNCA EM DOBRO: cada mensagem é "pega" com UPDATE ... WHERE status =
// 'pendente'. Duas voltas ao mesmo tempo não conseguem pegar a mesma linha —
// a segunda não muda nada e passa para a próxima.
//
// LOGS (LGPD): só ids e os 4 últimos dígitos do número. Nunca o texto.

import { createClient } from 'jsr:@supabase/supabase-js@2'
import { json, erro } from '../_compartilhado/evolution.ts'
import { carregarInstancia, type Instancia } from '../_compartilhado/instancias.ts'
import { enviarMensagem } from '../_compartilhado/enviar.ts'
import { atrasadaDemais, finalDoNumero, MOTIVO_ATRASO } from '../_compartilhado/regras.js'

const servico = createClient(
  Deno.env.get('SUPABASE_URL')!,
  Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
)

// Prazo da trava (migração 036): se esta função morrer sem soltar, a trava
// vence sozinha depois disto, e a volta seguinte assume.
const PRAZO_DA_TRAVA_S = 150
// Tempo máximo gasto numa volta. Cada envio pode levar até 20 s se a Evolution
// estiver lenta; passado isto, o resto fica para a próxima volta, que vem em
// 30 s. Melhor atrasar meio minuto do que a plataforma matar a função no meio.
const ORCAMENTO_MS = 60_000
const POR_VOLTA = 20
// Uma linha em 'enviando' há mais que isto é de uma volta que morreu no meio.
const PRESA_MS = 10 * 60 * 1000
const MOTIVO_PRESA = 'O envio foi interrompido no meio. Confira no WhatsApp se a mensagem saiu.'

// ---------------------------------------------------------------------------
// MENSAGENS AGENDADAS
// ---------------------------------------------------------------------------

async function terminar(id: string, campos: Record<string, unknown>) {
  const { error } = await servico.from('mensagens_agendadas').update(campos).eq('id', id)
  if (error) console.error(`agendada ${id}: não gravou o resultado — ${error.message}`)
}

async function rodarAgendadas(inicio: number) {
  // 1. As que ficaram presas em 'enviando' por uma volta que morreu.
  const { data: presas } = await servico
    .from('mensagens_agendadas')
    .update({ status: 'erro', erro: MOTIVO_PRESA })
    .eq('status', 'enviando')
    .lt('atualizado_em', new Date(Date.now() - PRESA_MS).toISOString())
    .select('id')
  for (const p of presas ?? []) console.warn(`agendada ${p.id}: estava presa em "enviando", marcada como erro`)

  // 2. As que chegaram na hora, das mais antigas para as mais novas.
  const { data: fila, error } = await servico
    .from('mensagens_agendadas')
    .select('id, conversa_id, texto, enviar_em, criado_por')
    .eq('status', 'pendente')
    .lte('enviar_em', new Date().toISOString())
    .order('enviar_em', { ascending: true })
    .limit(POR_VOLTA)
  if (error) {
    console.error('agendadas: não consegui ler a fila —', error.message)
    return
  }
  if (!fila?.length) return

  // Dentro de uma volta, a mesma instância e o mesmo autor não são lidos duas vezes.
  const instancias = new Map<string, Instancia | null>()
  const nomes = new Map<string, string | null>()

  for (const item of fila) {
    if (Date.now() - inicio > ORCAMENTO_MS) {
      console.log('agendadas: tempo da volta esgotado, o resto sai na próxima')
      return
    }

    // Um erro numa mensagem não pode derrubar as outras nem o relógio.
    try {
      // a. Pegar. Se nenhuma linha mudar, outra volta já pegou: pula.
      const { data: pega } = await servico
        .from('mensagens_agendadas')
        .update({ status: 'enviando' })
        .eq('id', item.id)
        .eq('status', 'pendente')
        .select('id')
      if (!pega?.length) continue

      // b. Atrasada demais: não sai.
      if (atrasadaDemais(item.enviar_em)) {
        await terminar(item.id, { status: 'erro', erro: MOTIVO_ATRASO })
        console.warn(`agendada ${item.id}: mais de 12 h de atraso, não enviada`)
        continue
      }

      // c. A conversa e o número que envia.
      const { data: conversa } = await servico
        .from('conversas').select('id, numero, instancia').eq('id', item.conversa_id).maybeSingle()
      if (!conversa) {
        await terminar(item.id, { status: 'erro', erro: 'A conversa não existe mais.' })
        continue
      }
      if (!instancias.has(conversa.instancia)) {
        instancias.set(conversa.instancia, await carregarInstancia(servico, conversa.instancia))
      }
      const instancia = instancias.get(conversa.instancia)
      if (!instancia?.token) {
        await terminar(item.id, { status: 'erro', erro: 'O número desta conversa não está mais no sistema.' })
        continue
      }

      // O nome de quem agendou, para o histórico mostrar quem mandou.
      if (item.criado_por && !nomes.has(item.criado_por)) {
        const { data: perfil } = await servico
          .from('perfis').select('nome').eq('user_id', item.criado_por).maybeSingle()
        nomes.set(item.criado_por, perfil?.nome ?? null)
      }

      // d. Enviar — o mesmo caminho do botão Enviar da tela.
      const resultado = await enviarMensagem({
        banco: servico,
        instancia,
        numero: conversa.numero,
        conversaId: conversa.id,
        texto: item.texto,
        enviadoPor: item.criado_por ? nomes.get(item.criado_por) ?? null : null,
        automacao: 'agendada',
      })

      // e. O resultado.
      switch (resultado.situacao) {
        case 'enviada':
          await terminar(item.id, { status: 'enviada', mensagem_id: resultado.mensagemId, erro: null })
          console.log(`agendada ${item.id}: enviada para ${finalDoNumero(conversa.numero)}`)
          break
        case 'enviada_sem_registro':
          // Saiu: marcar como erro faria alguém mandar de novo. Fica 'enviada',
          // com o aviso de que o histórico ficou sem ela.
          await terminar(item.id, { status: 'enviada', erro: 'Saiu, mas não entrou no histórico da conversa.' })
          console.warn(`agendada ${item.id}: enviada, mas sem registro — ${resultado.detalhe}`)
          break
        case 'recusada':
          await terminar(item.id, {
            status: 'erro', mensagem_id: resultado.mensagemId, erro: resultado.detalhe || 'O WhatsApp recusou o envio.',
          })
          console.warn(`agendada ${item.id}: recusada para ${finalDoNumero(conversa.numero)}`)
          break
        case 'sem_conversa':
          await terminar(item.id, { status: 'erro', erro: 'Não foi possível abrir a conversa.' })
          break
      }
    } catch (falha) {
      console.error(`agendada ${item.id}: erro inesperado —`, (falha as Error)?.message)
      // Se chegou a ser pega, não fica presa em 'enviando'.
      await terminar(item.id, { status: 'erro', erro: 'Erro inesperado no servidor ao enviar.' })
    }
  }
}

// ---------------------------------------------------------------------------
// A VOLTA
// ---------------------------------------------------------------------------

async function volta() {
  const inicio = Date.now()
  try {
    await rodarAgendadas(inicio)
  } catch (falha) {
    console.error('relógio: erro nas agendadas —', (falha as Error)?.message)
  }
  // (passo 8) as campanhas entram aqui, também dentro de um try/catch próprio.
}

Deno.serve(async (req) => {
  const token = req.headers.get('x-relogio-token') ?? ''
  if (!token) return erro('não autorizado', 401)
  const { data: confere, error: falhaToken } = await servico.rpc('conferir_token_relogio', { token })
  if (falhaToken) {
    console.error('relógio: não consegui conferir o segredo —', falhaToken.message)
    return erro('não autorizado', 401)
  }
  if (confere !== true) return erro('não autorizado', 401)

  // Se a volta anterior ainda não terminou, esta pula.
  const { data: pegou, error: falhaTrava } = await servico.rpc('pegar_relogio', { segundos: PRAZO_DA_TRAVA_S })
  if (falhaTrava) {
    console.error('relógio: não consegui pegar a trava —', falhaTrava.message)
    return json({ ok: false }, 500)
  }
  if (pegou !== true) return json({ ok: true, pulou: true })

  // Responde na hora e trabalha depois: o pg_net não fica esperando, e a volta
  // não depende de a conexão com o banco continuar aberta até o fim.
  const tarefa = (async () => {
    try {
      await volta()
    } finally {
      const { error } = await servico.rpc('soltar_relogio')
      if (error) console.error('relógio: não soltei a trava (vence sozinha) —', error.message)
    }
  })()
  // @ts-ignore — EdgeRuntime existe no Supabase, não nos tipos do Deno.
  if (typeof EdgeRuntime !== 'undefined') EdgeRuntime.waitUntil(tarefa)
  else await tarefa

  return json({ ok: true })
})
