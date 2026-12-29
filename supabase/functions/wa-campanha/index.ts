// Cria, edita e controla as campanhas (a mesma mensagem para vários contatos).
//
// Exige login (`verify_jwt = true`), como a `wa-enviar`: uma campanha é usar o
// WhatsApp de um número, e só quem pode usar o número mexe nela. Quem ENVIA é
// o relógio (`wa-relogio`), uma mensagem por vez — esta função nunca envia.
//
// Ações (corpo { acao, ... }):
//   criar          { nome, instancia, origem: 'conversas', conversaIds, publico }
//                  { nome, instancia, origem: 'lista', lista: [{ telefone, nome }], consentimento: true }
//   salvar         { id, nome, variacoes, intervaloMin, intervaloMax, limiteDiario,
//                    soHorarioComercial, rodapeSaida }           só rascunho ou pausada
//   preparar_imagem { id, nome, tamanho, mime }  → { caminho, token }   só rascunho
//   definir_imagem  { id, caminho, nome }  (caminho null = tirar a foto)  só rascunho
//   iniciar | pausar | retomar | cancelar | excluir   { id }
//
// TUDO É CONFERIDO AQUI, e não só na tela: limites do ritmo, tamanho do texto,
// situação da campanha e se a pessoa pode usar o número. As mudanças de
// situação levam a situação esperada no WHERE, para dois cliques ao mesmo tempo
// (ou o relógio concluindo a campanha) não brigarem.

import { createClient } from 'jsr:@supabase/supabase-js@2'
import { json, erro, preflight } from '../_compartilhado/evolution.ts'
import { quemChamou, podeUsar, type Quem } from '../_compartilhado/acesso.ts'
import { carregarInstancia } from '../_compartilhado/instancias.ts'
import { paraE164, variantesBR, telefonesDoCliente } from '../_compartilhado/telefone.ts'
import { extensaoDe } from '../_compartilhado/anexos.js'
import {
  LIMITE_LISTA, LIMITE_IMAGEM_BYTES, TIPOS_IMAGEM, TEXTO_INICIAL, PADRAO_RITMO,
  normalizarTelefone, semTelefoneRepetido, validarRitmo, validarVersoes, versoesValidas,
  podeEditarTexto, podeTrocarImagem, podeCancelar, podeExcluir,
} from '../_compartilhado/campanhas.js'

const BUCKET = 'whatsapp-midia'
const LOTE = 500
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

// Grava com a service_role: as tabelas não têm política de escrita para quem
// está logado (migração 038), justamente para que só esta função escreva nelas.
const servico = createClient(
  Deno.env.get('SUPABASE_URL')!,
  Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
)

// Lê tudo, de mil em mil: o Supabase corta em 1000 linhas sem avisar.
async function lerTudo(montar: (de: number, ate: number) => any): Promise<any[]> {
  const todas: any[] = []
  for (let de = 0; ; de += 1000) {
    const { data, error } = await montar(de, de + 999)
    if (error) throw new Error(error.message)
    todas.push(...(data ?? []))
    if ((data ?? []).length < 1000) return todas
  }
}

// Os telefones descadastrados, com as duas formas de cada celular (com e sem
// o nono dígito).
async function descadastrados(): Promise<Set<string>> {
  const linhas = await lerTudo((de, ate) =>
    servico.from('whatsapp_descadastros').select('numero').order('numero').range(de, ate))
  return new Set(linhas.flatMap((l) => variantesBR(l.numero)))
}

// A campanha, se a pessoa pode usar o número dela.
async function campanhaDe(quem: Quem, id: unknown) {
  if (!UUID.test(String(id ?? ''))) return { recusa: erro('campanha inválida') }
  const { data: campanha } = await servico.from('campanhas').select('*').eq('id', id).maybeSingle()
  if (!campanha) return { recusa: erro('campanha não encontrada', 404) }
  const instancia = await carregarInstancia(servico, campanha.instancia)
  if (!quem.gestao && instancia?.dono_id !== quem.userId) return { recusa: erro('campanha não encontrada', 404) }
  return { campanha }
}

// Muda a situação só se ela ainda for uma das esperadas.
async function mudarStatus(id: string, de: string[], campos: Record<string, unknown>, recusa: string) {
  const { data, error } = await servico
    .from('campanhas').update(campos).eq('id', id).in('status', de).select('*')
  if (error) {
    console.error(`campanha ${id}: não mudou a situação — ${error.message}`)
    return erro('não foi possível agora — tente de novo', 500)
  }
  if (!data?.length) return erro(recusa, 409)
  return json({ ok: true, campanha: data[0] })
}

// ---------------------------------------------------------------------------
// CRIAR
// ---------------------------------------------------------------------------

type Linha = {
  numero: string; nome: string | null; conversa_id: string | null
  cliente_id: string | null; origem: 'conversa' | 'importado'
}

async function criar(quem: Quem, corpo: any, comoUsuario: any) {
  const nome = String(corpo?.nome ?? '').trim()
  if (!nome) return erro('Dê um nome para a campanha.')
  if (nome.length > 120) return erro('O nome passou de 120 caracteres.')

  const instancia = await carregarInstancia(servico, String(corpo?.instancia ?? ''))
  if (!instancia) return erro('número de WhatsApp não encontrado', 404)
  if (!podeUsar(quem, instancia)) return erro('este número é de outra pessoa', 403)

  const fora = await descadastrados()
  const linhas: Linha[] = []
  let semNumero = 0
  let jaDescadastrados = 0

  if (corpo?.origem === 'conversas') {
    const ids: string[] = [...new Set<string>((Array.isArray(corpo?.conversaIds) ? corpo.conversaIds : []).map(String))]
      .filter((id) => UUID.test(id))
    if (!ids.length) return erro('Nenhum contato no público escolhido.')
    if (ids.length > LIMITE_LISTA) return erro(`No máximo ${LIMITE_LISTA} contatos por campanha.`)

    // Com o token de quem pediu: o RLS garante que só entram conversas que a
    // pessoa enxerga, e o filtro, que são do número da campanha.
    const achadas: any[] = []
    for (let i = 0; i < ids.length; i += 200) {
      const { data, error } = await comoUsuario
        .from('conversas')
        .select('id, numero, cliente_id, nome_whatsapp, ultima_em, clientes(nome)')
        .eq('instancia', instancia.instancia)
        .in('id', ids.slice(i, i + 200))
      if (error) return erro(`não foi possível ler os contatos: ${error.message}`, 500)
      achadas.push(...(data ?? []))
    }

    // A mesma pessoa pode ter duas conversas, com e sem o nono dígito, e recebia
    // a campanha em dobro. Fica a conversa mais recente.
    achadas.sort((a, b) => String(b.ultima_em ?? '').localeCompare(String(a.ultima_em ?? '')))
    for (const c of semTelefoneRepetido(achadas)) {
      if (!/^\d{12,13}$/.test(c.numero ?? '')) { semNumero++; continue }
      if (variantesBR(c.numero).some((v) => fora.has(v))) { jaDescadastrados++; continue }
      linhas.push({
        numero: c.numero,
        nome: (c.clientes?.nome || c.nome_whatsapp || null)?.slice(0, 100) ?? null,
        conversa_id: c.id,
        cliente_id: c.cliente_id,
        origem: 'conversa',
      })
    }
  } else if (corpo?.origem === 'lista') {
    if (corpo?.consentimento !== true) {
      return erro('Confirme que esses contatos autorizaram receber suas mensagens.')
    }
    const lista = Array.isArray(corpo?.lista) ? corpo.lista : []
    if (!lista.length) return erro('A lista está vazia.')
    if (lista.length > LIMITE_LISTA) return erro(`No máximo ${LIMITE_LISTA} números por lista.`)

    // As conversas que já existem neste número e os clientes do cadastro, por
    // telefone — nas duas formas do celular. Quem casa entra já vinculado, e a
    // mensagem cai na conversa que já existe em vez de abrir outra.
    const conversas = await lerTudo((de, ate) => servico
      .from('conversas').select('id, numero, cliente_id, nome_whatsapp')
      .eq('instancia', instancia.instancia).order('id').range(de, ate))
    const conversaPorNumero = new Map<string, any>()
    for (const c of conversas) for (const v of variantesBR(c.numero)) conversaPorNumero.set(v, c)

    const clientes = await lerTudo((de, ate) => comoUsuario
      .from('clientes').select('id, nome, telefone, telefones').order('id').range(de, ate))
    const clientePorNumero = new Map<string, any>()
    for (const cl of clientes) {
      for (const t of telefonesDoCliente(cl)) {
        const e164 = paraE164(t.numero)
        if (e164) for (const v of variantesBR(e164)) if (!clientePorNumero.has(v)) clientePorNumero.set(v, cl)
      }
    }

    const vistos = new Set<string>()
    for (const item of lista) {
      const numero = normalizarTelefone(item?.telefone)
      if (!numero) { semNumero++; continue }
      const variantes = variantesBR(numero)
      if (variantes.some((v) => vistos.has(v))) continue
      variantes.forEach((v) => vistos.add(v))
      if (variantes.some((v) => fora.has(v))) { jaDescadastrados++; continue }

      const conversa = variantes.map((v) => conversaPorNumero.get(v)).find(Boolean)
      const cliente = conversa?.cliente_id
        ? null
        : variantes.map((v) => clientePorNumero.get(v)).find(Boolean)
      linhas.push({
        // Se já existe conversa, o número dela (o que o WhatsApp reconhece).
        numero: conversa?.numero ?? numero,
        nome: (String(item?.nome ?? '').trim() || cliente?.nome || conversa?.nome_whatsapp || null)?.slice(0, 100) ?? null,
        conversa_id: conversa?.id ?? null,
        cliente_id: conversa?.cliente_id ?? cliente?.id ?? null,
        origem: 'importado',
      })
    }
  } else {
    return erro('origem do público desconhecida')
  }

  if (!linhas.length) {
    return erro(jaDescadastrados
      ? 'Todos os contatos escolhidos pediram para não receber mais mensagens.'
      : 'Nenhum contato com número válido.')
  }

  const { data: campanha, error: falhaCampanha } = await servico
    .from('campanhas')
    .insert({
      nome,
      instancia: instancia.instancia,
      variacoes: [TEXTO_INICIAL],
      intervalo_min: PADRAO_RITMO.intervaloMin,
      intervalo_max: PADRAO_RITMO.intervaloMax,
      limite_diario: PADRAO_RITMO.limiteDiario,
      so_horario_comercial: PADRAO_RITMO.soHorarioComercial,
      rodape_saida: PADRAO_RITMO.rodapeSaida,
      publico: { origem: corpo.origem, ...(typeof corpo?.publico === 'object' ? corpo.publico : {}) },
      consentimento_em: corpo.origem === 'lista' ? new Date().toISOString() : null,
      criado_por: quem.userId,
    })
    .select('id')
    .single()
  if (falhaCampanha) {
    console.error('campanha: falha ao criar —', falhaCampanha.message)
    return erro('não foi possível criar a campanha agora — tente de novo', 500)
  }

  // Os destinatários em lotes. Se um lote falhar, a campanha some inteira (o
  // cascade leva os que já entraram): meia campanha é pior que nenhuma.
  for (let i = 0; i < linhas.length; i += LOTE) {
    const { error } = await servico.from('campanha_destinatarios').insert(
      linhas.slice(i, i + LOTE).map((l) => ({ ...l, campanha_id: campanha.id })),
    )
    if (error) {
      console.error(`campanha ${campanha.id}: falha nos destinatários — ${error.message}`)
      await servico.from('campanhas').delete().eq('id', campanha.id)
      return erro('não foi possível gravar os contatos da campanha — tente de novo', 500)
    }
  }

  return json({ ok: true, id: campanha.id, total: linhas.length, semNumero, descadastrados: jaDescadastrados })
}

// ---------------------------------------------------------------------------
// EDITAR
// ---------------------------------------------------------------------------

async function salvar(campanha: any, corpo: any) {
  if (!podeEditarTexto(campanha.status)) {
    return erro('A campanha só pode ser editada em rascunho ou pausada. Pause antes de mudar.', 409)
  }
  const nome = String(corpo?.nome ?? campanha.nome).trim()
  if (!nome || nome.length > 120) return erro('O nome vai de 1 a 120 caracteres.')
  const versoes = validarVersoes(corpo?.variacoes ?? campanha.variacoes)
  if (versoes.erro) return erro(versoes.erro)
  const ritmo = validarRitmo({
    intervaloMin: corpo?.intervaloMin ?? campanha.intervalo_min,
    intervaloMax: corpo?.intervaloMax ?? campanha.intervalo_max,
    limiteDiario: corpo?.limiteDiario ?? campanha.limite_diario,
  })
  if (ritmo.erro) return erro(ritmo.erro)

  return mudarStatus(campanha.id, ['rascunho', 'pausada'], {
    nome,
    variacoes: versoes.variacoes,
    intervalo_min: ritmo.intervaloMin,
    intervalo_max: ritmo.intervaloMax,
    limite_diario: ritmo.limiteDiario,
    so_horario_comercial: corpo?.soHorarioComercial ?? campanha.so_horario_comercial,
    rodape_saida: corpo?.rodapeSaida ?? campanha.rodape_saida,
  }, 'A campanha mudou de situação enquanto você editava. Recarregue a página.')
}

const caminhoDaImagem = (id: string, nome: string) =>
  `campanhas/${id}/imagem-${crypto.randomUUID()}.${extensaoDe(nome) || 'jpg'}`
const caminhoEhDaCampanha = (caminho: string, id: string) =>
  new RegExp(`^campanhas/${id}/imagem-[0-9a-f-]{36}\\.(jpe?g|png|webp)$`).test(caminho)

async function prepararImagem(campanha: any, corpo: any) {
  if (!podeTrocarImagem(campanha.status)) return erro('A foto só pode ser trocada em rascunho.', 409)
  const nome = String(corpo?.nome ?? '')
  const tamanho = Number(corpo?.tamanho) || 0
  if (!TIPOS_IMAGEM.includes(String(corpo?.mime ?? '')) || !['jpg', 'jpeg', 'png', 'webp'].includes(extensaoDe(nome))) {
    return erro('A foto precisa ser JPG, PNG ou WebP.')
  }
  if (tamanho <= 0 || tamanho > LIMITE_IMAGEM_BYTES) return erro('A foto precisa ter até 5 MB.')
  const caminho = caminhoDaImagem(campanha.id, nome)
  const { data, error } = await servico.storage.from(BUCKET).createSignedUploadUrl(caminho)
  if (error || !data) return erro('não foi possível preparar o envio da foto', 500)
  return json({ ok: true, caminho, token: data.token })
}

async function definirImagem(campanha: any, corpo: any) {
  if (!podeTrocarImagem(campanha.status)) return erro('A foto só pode ser trocada em rascunho.', 409)
  const caminho = corpo?.caminho ? String(corpo.caminho) : null
  if (caminho) {
    if (!caminhoEhDaCampanha(caminho, campanha.id)) return erro('esta foto não é desta campanha', 403)
    const { error } = await servico.storage.from(BUCKET).createSignedUrl(caminho, 60)
    if (error) return erro('a foto não chegou ao servidor — tente de novo', 409)
  }
  const resposta = await mudarStatus(campanha.id, ['rascunho'], {
    midia_path: caminho,
    midia_nome: caminho ? String(corpo?.nome || 'imagem').slice(0, 200) : null,
  }, 'A foto só pode ser trocada em rascunho.')
  // A foto antiga não serve a mais ninguém: nenhuma mensagem saiu com ela.
  if (resposta.ok && campanha.midia_path && campanha.midia_path !== caminho) {
    await servico.storage.from(BUCKET).remove([campanha.midia_path])
  }
  return resposta
}

// ---------------------------------------------------------------------------
// A PORTA
// ---------------------------------------------------------------------------

Deno.serve(async (req) => {
  const opcoes = preflight(req)
  if (opcoes) return opcoes

  const { quem, recusa } = await quemChamou(req)
  if (recusa) return recusa

  let corpo: any
  try {
    corpo = await req.json()
  } catch {
    return erro('corpo inválido')
  }

  const comoUsuario = createClient(
    Deno.env.get('SUPABASE_URL')!,
    Deno.env.get('SUPABASE_ANON_KEY')!,
    { global: { headers: { Authorization: req.headers.get('Authorization') ?? '' } } },
  )

  try {
    if (corpo?.acao === 'criar') return await criar(quem!, corpo, comoUsuario)

    const { campanha, recusa: semCampanha } = await campanhaDe(quem!, corpo?.id)
    if (semCampanha) return semCampanha

    switch (corpo?.acao) {
      case 'salvar':
        return await salvar(campanha, corpo)
      case 'preparar_imagem':
        return await prepararImagem(campanha, corpo)
      case 'definir_imagem':
        return await definirImagem(campanha, corpo)

      case 'iniciar':
        if (!versoesValidas(campanha.variacoes).length) {
          return erro('Escreva a mensagem antes de iniciar (o texto inicial não conta).')
        }
        return await mudarStatus(campanha.id, ['rascunho'], {
          status: 'enviando', iniciada_em: new Date().toISOString(), proximo_envio_em: new Date().toISOString(),
          motivo_pausa: null,
        }, 'Esta campanha já foi iniciada.')

      case 'pausar':
        return await mudarStatus(campanha.id, ['enviando'], { status: 'pausada', motivo_pausa: null },
          'A campanha não está enviando.')

      case 'retomar':
        if (!versoesValidas(campanha.variacoes).length) return erro('Escreva a mensagem antes de retomar.')
        return await mudarStatus(campanha.id, ['pausada'], {
          status: 'enviando', proximo_envio_em: new Date().toISOString(), motivo_pausa: null,
        }, 'A campanha não está pausada.')

      case 'cancelar': {
        if (!podeCancelar(campanha.status)) return erro('Esta campanha já terminou.', 409)
        const resposta = await mudarStatus(campanha.id, ['rascunho', 'enviando', 'pausada'], {
          status: 'cancelada', concluida_em: new Date().toISOString(), proximo_envio_em: null,
        }, 'Esta campanha já terminou.')
        if (resposta.ok) {
          await servico.from('campanha_destinatarios')
            .update({ status: 'ignorado', erro: 'campanha cancelada' })
            .eq('campanha_id', campanha.id).eq('status', 'pendente')
        }
        return resposta
      }

      case 'excluir': {
        if (!podeExcluir(campanha.status)) return erro('Só dá para excluir rascunho ou campanha cancelada.', 409)
        const { data, error } = await servico
          .from('campanhas').delete().eq('id', campanha.id).in('status', ['rascunho', 'cancelada']).select('id')
        if (error) return erro('não foi possível excluir agora — tente de novo', 500)
        if (!data?.length) return erro('A campanha mudou de situação. Recarregue a página.', 409)
        // A foto só some se nenhuma mensagem saiu com ela (o balão da conversa
        // ainda aponta para o arquivo).
        if (campanha.midia_path && campanha.status === 'rascunho') {
          await servico.storage.from(BUCKET).remove([campanha.midia_path])
        }
        return json({ ok: true })
      }
    }
    return erro('ação desconhecida')
  } catch (falha) {
    console.error('wa-campanha: erro inesperado —', (falha as Error)?.message)
    return erro('erro inesperado no servidor — tente de novo', 500)
  }
})
