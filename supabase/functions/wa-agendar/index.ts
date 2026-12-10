// Agenda (ou cancela) uma mensagem de texto para sair sozinha mais tarde.
//
// Exige login (`verify_jwt = true`), como a `wa-enviar`. Quem manda de fato a
// mensagem, na hora marcada, é o relógio (`wa-relogio`) — esta função só
// confere o pedido e grava a linha em `mensagens_agendadas`.
//
// Corpo esperado:
//   { acao: 'agendar', conversaId, texto, quando }   quando = "2026-11-27T14:30",
//                                                    no horário de Brasília
//   { acao: 'cancelar', id }
//
// TUDO É CONFERIDO AQUI, e não só na tela: texto, tamanho, horário e se a pessoa
// pode usar a conversa. A tela confere também, mas só para avisar mais cedo.

import { createClient } from 'jsr:@supabase/supabase-js@2'
import { json, erro, preflight } from '../_compartilhado/evolution.ts'
import { quemChamou } from '../_compartilhado/acesso.ts'
import { validarAgendamento } from '../_compartilhado/regras.js'

// Grava com a service_role: a tabela não tem política de escrita para quem está
// logado (migração 036), justamente para que só esta função escreva nela, e
// depois de conferir tudo.
const servico = createClient(
  Deno.env.get('SUPABASE_URL')!,
  Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
)

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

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

  // O cliente com o token de quem chamou: é por ele que se descobre se a pessoa
  // enxerga a conversa. O RLS (pode_ver_conversa) decide, e não esta função.
  const comoUsuario = createClient(
    Deno.env.get('SUPABASE_URL')!,
    Deno.env.get('SUPABASE_ANON_KEY')!,
    { global: { headers: { Authorization: req.headers.get('Authorization') ?? '' } } },
  )

  if (corpo?.acao === 'agendar') {
    const conversaId = String(corpo?.conversaId ?? '')
    if (!UUID.test(conversaId)) return erro('conversa inválida')

    const { data: conversa } = await comoUsuario
      .from('conversas').select('id').eq('id', conversaId).maybeSingle()
    if (!conversa) return erro('conversa não encontrada', 404)

    const pedido = validarAgendamento({ texto: corpo?.texto, quando: corpo?.quando })
    if (pedido.erro) return erro(pedido.erro)

    const { data: criada, error } = await servico
      .from('mensagens_agendadas')
      .insert({
        conversa_id: conversaId,
        texto: pedido.texto,
        enviar_em: pedido.enviarEm.toISOString(),
        criado_por: quem!.userId,
      })
      .select('id, conversa_id, texto, enviar_em, status, erro, criado_em')
      .single()
    if (error) {
      console.error('agendar: falha ao gravar', error.message)
      return erro('não foi possível agendar agora — tente de novo', 500)
    }
    return json({ ok: true, agendada: criada })
  }

  if (corpo?.acao === 'cancelar') {
    const id = String(corpo?.id ?? '')
    if (!UUID.test(id)) return erro('agendamento inválido')

    // Enxerga? (a política de leitura é a da conversa)
    const { data: visivel } = await comoUsuario
      .from('mensagens_agendadas').select('id').eq('id', id).maybeSingle()
    if (!visivel) return erro('agendamento não encontrado', 404)

    // UM único UPDATE, com a condição no WHERE: se o relógio pegou a mensagem
    // um instante antes, o status já não é 'pendente', nenhuma linha muda e o
    // cancelamento é recusado. Ler e depois gravar deixaria uma brecha entre as
    // duas coisas, e a mensagem sairia mesmo "cancelada".
    const { data: cancelada, error } = await servico
      .from('mensagens_agendadas')
      .update({ status: 'cancelada' })
      .eq('id', id)
      .eq('status', 'pendente')
      .select('id')
    if (error) {
      console.error('cancelar: falha ao gravar', error.message)
      return erro('não foi possível cancelar agora — tente de novo', 500)
    }
    if (!cancelada?.length) return erro('Essa mensagem já foi enviada.', 409)
    return json({ ok: true })
  }

  return erro('ação desconhecida')
})
