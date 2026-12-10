// Envia uma mensagem de texto pelo WhatsApp.
//
// Só quem está logado no Waterfall chega aqui: `verify_jwt = true` no
// config.toml faz o Supabase recusar a chamada sem o token do usuário. O
// navegador chama com `supabase.functions.invoke`, que já manda o JWT da
// sessão — nenhuma credencial da Evolution passa perto do front.
//
// Corpo esperado:
//   { conversaId?, clienteId?, numero?, instancia?, texto, oportunidadeId?, enviadoPor? }
// Pelo menos um entre conversaId / clienteId / numero.
//
// POR QUAL NÚMERO SAI (migração 034, um número por usuário): a conversa que já
// existe sai pelo número dela. Conversa nova sai pelo `instancia` pedido — o
// que a tela tem selecionado —, senão pelo número de quem enviou, e a gestão
// sem número próprio usa o da empresa. Quem não é gestão só envia pelo dele.

import { createClient } from 'jsr:@supabase/supabase-js@2'
import { configuracaoAusente, json, erro, preflight } from '../_compartilhado/evolution.ts'
import { quemChamou, podeUsar } from '../_compartilhado/acesso.ts'
import { paraE164 } from '../_compartilhado/telefone.ts'
import { INSTANCIA_EMPRESA, carregarInstancia, instanciaDoUsuario } from '../_compartilhado/instancias.ts'
import { enviarTexto } from '../_compartilhado/enviar.ts'

// Só para ler a chave do número (`whatsapp_tokens`), que nenhum usuário lê. O
// resto desta função usa o token de quem chamou, com o RLS valendo.
const servico = createClient(
  Deno.env.get('SUPABASE_URL')!,
  Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
)

Deno.serve(async (req) => {
  const opcoes = preflight(req)
  if (opcoes) return opcoes

  const faltando = configuracaoAusente()
  if (faltando) return erro(faltando, 500)

  const { quem, recusa } = await quemChamou(req)
  if (recusa) return recusa

  let corpo: any
  try {
    corpo = await req.json()
  } catch {
    return erro('corpo inválido')
  }

  const texto = String(corpo?.texto ?? '').trim()
  if (!texto) return erro('texto vazio')

  // Usa o token do usuário que chamou: assim o RLS continua valendo na leitura,
  // e não é a service_role decidindo o que ele pode ver.
  const supabase = createClient(
    Deno.env.get('SUPABASE_URL')!,
    Deno.env.get('SUPABASE_ANON_KEY')!,
    { global: { headers: { Authorization: req.headers.get('Authorization') ?? '' } } },
  )

  // 1. Descobrir para qual número vai.
  let numero = corpo?.numero ? paraE164(corpo.numero) : ''
  let conversaId: string | null = corpo?.conversaId ?? null
  let nomeInstancia = corpo?.instancia ? String(corpo.instancia) : ''

  if (conversaId) {
    // O RLS já esconde a conversa de quem não pode usar o número dela.
    const { data } = await supabase
      .from('conversas').select('id, numero, instancia').eq('id', conversaId).maybeSingle()
    if (!data) return erro('conversa não encontrada', 404)
    numero = data.numero
    nomeInstancia = data.instancia
  } else if (!numero && corpo?.clienteId) {
    const { data } = await supabase
      .from('clientes').select('telefone').eq('id', corpo.clienteId).maybeSingle()
    numero = paraE164(data?.telefone)
  }

  if (!numero) return erro('número não encontrado ou inválido')

  // O número que envia.
  const instancia = nomeInstancia
    ? await carregarInstancia(servico, nomeInstancia)
    : (await instanciaDoUsuario(servico, quem!.userId)) ??
      (quem!.gestao ? await carregarInstancia(servico, INSTANCIA_EMPRESA) : null)
  if (!instancia) return erro('você ainda não conectou um número de WhatsApp', 409)
  if (!podeUsar(quem!, instancia)) return erro('este número é de outra pessoa', 403)
  if (!instancia.token) return erro('este número não tem chave da Evolution guardada no sistema', 500)

  // 2. Garantir a conversa, enviar e gravar no histórico. É o mesmo caminho das
  // mensagens agendadas e das campanhas (ver _compartilhado/enviar.ts).
  const resultado = await enviarTexto({
    banco: supabase,
    instancia,
    numero,
    conversaId,
    clienteId: corpo?.clienteId ?? null,
    texto,
    oportunidadeId: corpo?.oportunidadeId ?? null,
    enviadoPor: corpo?.enviadoPor ?? null,
  })

  switch (resultado.situacao) {
    case 'sem_conversa':
      return erro(resultado.detalhe, 500)

    case 'recusada':
      return json({
        erro: 'a Evolution recusou o envio',
        detalhe: resultado.detalhe,
        conversaId: resultado.conversaId,
        mensagemId: resultado.mensagemId,
      }, 502)

    case 'enviada_sem_registro':
      // Saiu no WhatsApp mas não entrou no banco: é melhor dizer isso na cara do
      // que fingir sucesso e deixar um buraco silencioso no histórico.
      return json({
        aviso: 'mensagem enviada, mas não foi possível gravá-la no histórico',
        detalhe: resultado.detalhe,
        conversaId: resultado.conversaId,
      }, 207)

    case 'enviada':
      return json({
        ok: true,
        conversaId: resultado.conversaId,
        mensagemId: resultado.mensagemId,
        waMessageId: resultado.waMessageId,
      })
  }
})
