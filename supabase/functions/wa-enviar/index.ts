// Envia uma mensagem pelo WhatsApp: texto, foto, vídeo, áudio ou documento.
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
// COM ARQUIVO são dois passos, e o arquivo não passa por dentro desta função
// (a memória dela é pouca para um vídeo):
//   1. { acao: 'preparar_anexo', <destino>, nome, tamanho }
//      → { conversaId, caminho, token }: o navegador sobe o arquivo direto para
//        o bucket `whatsapp-midia`, com um token que só vale para aquele caminho;
//   2. { <destino>, texto, anexo: { caminho, tipo, nome } } → envia. A Evolution
//      baixa o arquivo por um endereço temporário. O texto vira a legenda.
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
import { enviarMensagem, garantirConversa, type Anexo } from '../_compartilhado/enviar.ts'
import {
  TIPO_NA_EVOLUTION, caminhoDoAnexo, caminhoEhDaConversa, recusaDoAnexo,
} from '../_compartilhado/anexos.js'

const BUCKET = 'whatsapp-midia'
// Quanto tempo o endereço do arquivo vale para a Evolution baixar.
const VALIDADE_ANEXO_S = 10 * 60

// Só para ler a chave do número (`whatsapp_tokens`), que nenhum usuário lê, e
// para assinar os endereços dos anexos depois de conferido o acesso. O resto
// desta função usa o token de quem chamou, com o RLS valendo.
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
  const preparando = corpo?.acao === 'preparar_anexo'
  if (!texto && !preparando && !corpo?.anexo) return erro('texto vazio')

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

  // Passo 1 do arquivo: o endereço para onde o navegador vai subir. A conversa
  // precisa existir já aqui, porque a pasta do arquivo é ela.
  if (preparando) {
    const nome = String(corpo?.nome ?? '')
    const recusa = recusaDoAnexo({ nome, tamanho: corpo?.tamanho })
    if (recusa) return erro(recusa)
    const aberta = await garantirConversa({
      banco: supabase, instancia, numero, conversaId, clienteId: corpo?.clienteId ?? null,
    })
    if (!aberta.conversaId) return erro(aberta.falha ?? 'não foi possível abrir a conversa', 500)
    const caminho = caminhoDoAnexo(aberta.conversaId, crypto.randomUUID(), nome)
    const { data, error } = await servico.storage.from(BUCKET).createSignedUploadUrl(caminho)
    if (error || !data) {
      console.error('anexo: não consegui preparar o upload —', error?.message)
      return erro('não foi possível preparar o envio do arquivo', 500)
    }
    return json({ ok: true, conversaId: aberta.conversaId, caminho, token: data.token })
  }

  // Passo 2: o arquivo já subiu.
  let anexo: Anexo | null = null
  if (corpo?.anexo) {
    const { caminho, tipo, nome } = corpo.anexo
    if (!Object.hasOwn(TIPO_NA_EVOLUTION, tipo)) return erro('tipo de arquivo desconhecido')
    if (!caminhoEhDaConversa(caminho, conversaId)) return erro('este arquivo não é desta conversa', 403)
    const { data, error } = await servico.storage.from(BUCKET).createSignedUrl(
      caminho, VALIDADE_ANEXO_S,
      // A Evolution reconhece o vídeo pelo fim do endereço: terminando em .mp4,
      // ela não recusa as variações de MP4 que cada celular grava.
      tipo === 'video' ? { download: 'video.mp4' } : undefined,
    )
    // Arquivo que não subiu cai aqui. Importa: a Evolution não confere a
    // resposta do download e mandaria a mensagem de erro como se fosse o arquivo.
    if (error || !data) return erro('o arquivo não chegou ao servidor — tente de novo', 409)
    anexo = { caminho, tipo, nome: String(nome || 'arquivo').slice(0, 200), url: data.signedUrl }
  }

  // 2. Garantir a conversa, enviar e gravar no histórico. É o mesmo caminho das
  // mensagens agendadas e das campanhas (ver _compartilhado/enviar.ts).
  const resultado = await enviarMensagem({
    banco: supabase,
    instancia,
    numero,
    conversaId,
    clienteId: corpo?.clienteId ?? null,
    texto,
    anexo,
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
