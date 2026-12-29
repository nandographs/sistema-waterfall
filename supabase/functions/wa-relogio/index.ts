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
//   2. o motor das campanhas — no máximo 1 envio por volta (migração 038).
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
import { enviarMensagem, type Anexo } from '../_compartilhado/enviar.ts'
import { atrasadaDemais, finalDoNumero, MOTIVO_ATRASO } from '../_compartilhado/regras.js'
import { variantesBR } from '../_compartilhado/telefone.ts'
import {
  FALHAS_PARA_PAUSAR, dentroDoHorarioComercial, inicioDoDia, montarTexto, primeiroNome,
  proximoIntervalo, sortearVersao,
} from '../_compartilhado/campanhas.js'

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
// Quanto tempo o endereço da foto da campanha vale para a Evolution baixar.
const VALIDADE_MIDIA_S = 10 * 60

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
// CAMPANHAS — no máximo UMA mensagem por volta, no sistema inteiro
// ---------------------------------------------------------------------------
// A volta já é única (a trava do relógio), e aqui sai no máximo um envio de
// verdade. Com a volta a cada 30 s e a espera sorteada de no mínimo 30 s, é
// impossível disparar em rajada — mesmo com várias campanhas ao mesmo tempo.

// Só começa a campanha se a volta ainda estiver no início: um envio de foto
// pode levar até 120 s, e a função não pode passar do tempo da plataforma.
const CAMPANHA_ATE_MS = 20_000
// Quantos pulados (descadastrado, número inválido) uma volta resolve antes de
// desistir. Pular não envia nada, então não precisa esperar o intervalo.
const PULOS_POR_VOLTA = 30
const BUCKET = 'whatsapp-midia'

async function marcarDestinatario(id: string, campos: Record<string, unknown>) {
  const { error } = await servico.from('campanha_destinatarios').update(campos).eq('id', id)
  if (error) console.error(`destinatário ${id}: não gravou o resultado — ${error.message}`)
}

async function descadastrado(numero: string): Promise<boolean> {
  const { data } = await servico
    .from('whatsapp_descadastros').select('numero').in('numero', variantesBR(numero)).limit(1)
  return !!data?.length
}

// Esta pessoa já foi atendida nesta campanha pela outra forma do número (com ou
// sem o nono dígito)? O unique da tabela só pega o número idêntico. 'erro' conta:
// num tempo esgotado a mensagem pode ter saído. Se a consulta falhar, lança —
// sem saber, não envia.
async function jaTentado(campanhaId: string, dest: { id: string; numero: string }): Promise<boolean> {
  const { data, error } = await servico
    .from('campanha_destinatarios')
    .select('id')
    .eq('campanha_id', campanhaId)
    .in('numero', variantesBR(dest.numero))
    .in('status', ['enviando', 'enviada', 'erro'])
    .neq('id', dest.id)
    .limit(1)
  if (error) throw new Error(`não consegui conferir se o contato é repetido: ${error.message}`)
  return !!data?.length
}

// Escolhe a campanha que pode enviar AGORA. Uma esperando o horário abrir ou o
// limite do dia não trava as outras.
async function escolherCampanha(agora: Date) {
  const { data: prontas, error } = await servico
    .from('campanhas')
    .select('*')
    .eq('status', 'enviando')
    .or(`proximo_envio_em.is.null,proximo_envio_em.lte.${agora.toISOString()}`)
    .order('proximo_envio_em', { ascending: true, nullsFirst: true })
  if (error) {
    console.error('campanhas: não consegui ler a fila —', error.message)
    return null
  }
  const aberto = dentroDoHorarioComercial(agora)
  const desde = inicioDoDia(agora).toISOString()
  for (const c of prontas ?? []) {
    if (c.so_horario_comercial && !aberto) continue
    const { count } = await servico
      .from('campanha_destinatarios')
      .select('id', { count: 'exact', head: true })
      .eq('campanha_id', c.id)
      .gte('enviado_em', desde)
    if ((count ?? 0) >= c.limite_diario) continue
    return c
  }
  return null
}

async function pausarSozinha(campanhaId: string, motivo: string) {
  await servico.from('campanhas')
    .update({ status: 'pausada', motivo_pausa: motivo, proximo_envio_em: null })
    .eq('id', campanhaId).eq('status', 'enviando')
  console.warn(`campanha ${campanhaId}: pausada sozinha — ${motivo}`)
}

async function rodarCampanhas() {
  // 1. Destinatários presos em 'enviando' por uma volta que morreu no meio.
  const { data: presos } = await servico
    .from('campanha_destinatarios')
    .update({ status: 'erro', erro: MOTIVO_PRESA, enviado_em: new Date().toISOString() })
    .eq('status', 'enviando')
    .lt('atualizado_em', new Date(Date.now() - PRESA_MS).toISOString())
    .select('id')
  for (const p of presos ?? []) console.warn(`destinatário ${p.id}: estava preso em "enviando", marcado como erro`)

  const agora = new Date()
  const campanha = await escolherCampanha(agora)
  if (!campanha) return

  // 2. O número que envia. Desconectado, a campanha pausa ANTES de gastar
  // destinatários com erro — eles continuam na fila para quando voltar.
  const instancia = await carregarInstancia(servico, campanha.instancia)
  if (!instancia?.token) {
    await pausarSozinha(campanha.id, 'O número desta campanha não está mais no sistema.')
    return
  }
  if (instancia.conectado === false) {
    await pausarSozinha(campanha.id, 'O WhatsApp deste número está desconectado. Conecte e retome a campanha.')
    return
  }

  let nomeDoAutor: string | null = null
  if (campanha.criado_por) {
    const { data: perfil } = await servico
      .from('perfis').select('nome').eq('user_id', campanha.criado_por).maybeSingle()
    nomeDoAutor = perfil?.nome ?? null
  }

  for (let pulos = 0; pulos <= PULOS_POR_VOLTA; pulos++) {
    // 3. O próximo da fila, na ordem em que entrou.
    const { data: dest } = await servico
      .from('campanha_destinatarios')
      .select('id, numero, nome, conversa_id, cliente_id')
      .eq('campanha_id', campanha.id)
      .eq('status', 'pendente')
      .order('criado_em', { ascending: true })
      .order('id', { ascending: true })
      .limit(1)
      .maybeSingle()
    if (!dest) {
      await servico.from('campanhas')
        .update({ status: 'concluida', concluida_em: new Date().toISOString(), proximo_envio_em: null })
        .eq('id', campanha.id).eq('status', 'enviando')
      console.log(`campanha ${campanha.id}: concluída`)
      return
    }

    // Conferido antes de pegar: se a consulta falhar, ele continua na fila.
    const repetido = await jaTentado(campanha.id, dest)

    // 4. Pegar ANTES de enviar: só segue quem mudou pendente → enviando. É o
    // que impede mandar duas vezes para a mesma pessoa.
    const { data: pego } = await servico
      .from('campanha_destinatarios')
      .update({ status: 'enviando' })
      .eq('id', dest.id).eq('status', 'pendente')
      .select('id')
    if (!pego?.length) return

    // 5. Quem não pode receber é pulado — não conta como envio nem espera.
    const versao = sortearVersao(campanha.variacoes)
    const motivoPulo = !versao
      ? 'campanha sem texto'
      : !/^\d{12,13}$/.test(dest.numero)
        ? 'número inválido'
        : (await descadastrado(dest.numero))
          ? 'descadastrado'
          : repetido
            ? 'contato repetido'
            : null
    if (motivoPulo) {
      await marcarDestinatario(dest.id, { status: 'ignorado', erro: motivoPulo })
      if (!versao) return // sem texto, todos seriam pulados: espera alguém corrigir
      continue
    }

    // 6. Montar e enviar — o mesmo caminho do botão Enviar da tela.
    const texto = montarTexto(versao, primeiroNome(dest.nome), campanha.rodape_saida)
    let anexo: Anexo | null = null
    let falha: string | null = null
    let mensagemId: string | null = null
    let conversaId: string | null = dest.conversa_id
    let avisoSemRegistro: string | null = null

    try {
      if (campanha.midia_path) {
        const { data: assinada, error } = await servico.storage.from(BUCKET)
          .createSignedUrl(campanha.midia_path, VALIDADE_MIDIA_S)
        if (error || !assinada) throw new Error('A foto da campanha não foi encontrada no servidor.')
        anexo = {
          tipo: 'imagem', caminho: campanha.midia_path,
          nome: campanha.midia_nome || 'imagem', url: assinada.signedUrl,
        }
      }
      const resultado = await enviarMensagem({
        banco: servico,
        instancia,
        numero: dest.numero,
        conversaId: dest.conversa_id,
        clienteId: dest.cliente_id,
        texto,
        anexo,
        enviadoPor: nomeDoAutor,
        automacao: 'campanha',
      })
      switch (resultado.situacao) {
        case 'enviada':
          mensagemId = resultado.mensagemId
          conversaId = resultado.conversaId
          break
        case 'enviada_sem_registro':
          conversaId = resultado.conversaId
          avisoSemRegistro = 'Saiu, mas não entrou no histórico da conversa.'
          break
        case 'recusada':
          conversaId = resultado.conversaId
          mensagemId = resultado.mensagemId
          falha = resultado.detalhe || 'O WhatsApp recusou o envio.'
          break
        case 'sem_conversa':
          falha = 'Não foi possível abrir a conversa.'
          break
      }
    } catch (e) {
      falha = (e as Error)?.message || 'Erro inesperado no servidor ao enviar.'
    }

    // 7. O resultado, e quando pode sair o próximo.
    await marcarDestinatario(dest.id, {
      status: falha ? 'erro' : 'enviada',
      erro: falha ? falha.slice(0, 500) : avisoSemRegistro,
      mensagem_id: mensagemId,
      conversa_id: conversaId,
      enviado_em: new Date().toISOString(),
    })
    await servico.from('campanhas').update({
      proximo_envio_em: new Date(Date.now() + proximoIntervalo(campanha.intervalo_min, campanha.intervalo_max)).toISOString(),
    }).eq('id', campanha.id)
    console.log(`campanha ${campanha.id}: ${falha ? 'erro' : 'enviada'} para ${finalDoNumero(dest.numero)}`)

    // 8. Erros seguidos querem dizer número caído ou lista ruim: pausa sozinha.
    if (falha) {
      const { data: ultimos } = await servico
        .from('campanha_destinatarios')
        .select('status')
        .eq('campanha_id', campanha.id)
        .not('enviado_em', 'is', null)
        .order('enviado_em', { ascending: false })
        .limit(FALHAS_PARA_PAUSAR)
      if (ultimos?.length === FALHAS_PARA_PAUSAR && ultimos.every((u) => u.status === 'erro')) {
        await pausarSozinha(campanha.id,
          `${FALHAS_PARA_PAUSAR} erros seguidos. Confira se o WhatsApp está conectado e se a lista está certa, e retome.`)
      }
    }
    return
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
  if (Date.now() - inicio > CAMPANHA_ATE_MS) {
    console.log('campanhas: a volta já foi longa, ficam para a próxima')
    return
  }
  try {
    await rodarCampanhas()
  } catch (falha) {
    console.error('relógio: erro nas campanhas —', (falha as Error)?.message)
  }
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
