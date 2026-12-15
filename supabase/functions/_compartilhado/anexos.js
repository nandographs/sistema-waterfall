// Regras puras dos anexos que SAEM pelo WhatsApp (foto, vídeo, áudio, documento).
//
// JavaScript puro pelo mesmo motivo de `regras.js`: a tela, as Edge Functions e
// o teste (scripts/testar-anexos.mjs) usam o mesmo arquivo.

// O teto do Supabase por arquivo no plano gratuito. Passou disto, o upload é
// recusado de qualquer jeito: melhor avisar antes de a pessoa esperar.
export const LIMITE_ANEXO_BYTES = 50 * 1024 * 1024
// Quantos arquivos de uma vez. Uma rajada grande é o que faz o WhatsApp
// desconfiar do número.
export const LIMITE_ANEXOS = 10
// Acima disto o WhatsApp não aceita o texto como legenda.
export const LIMITE_LEGENDA = 1024

// O nome de cada tipo na Evolution (POST /send/media).
export const TIPO_NA_EVOLUTION = {
  imagem: 'image', video: 'video', audio: 'audio', documento: 'document',
}

export function extensaoDe(nome) {
  return /\.([a-z0-9]{1,5})$/i.exec(String(nome ?? ''))?.[1].toLowerCase() ?? ''
}

// Como o arquivo vai sair. A Evolution confere o conteúdo e RECUSA o que foge
// disto: imagem só JPG, PNG ou WebP; vídeo só MP4. O resto (vídeo .mov do
// iPhone, GIF, HEIC) vai como documento: chega inteiro, e a pessoa abre.
export function tipoDoAnexo({ nome, mime }) {
  const ext = extensaoDe(nome)
  const tipo = String(mime ?? '').split(';')[0].trim().toLowerCase()
  if (['image/jpeg', 'image/png', 'image/webp'].includes(tipo) || ['jpg', 'jpeg', 'png', 'webp'].includes(ext)) return 'imagem'
  if (tipo === 'video/mp4' || ext === 'mp4') return 'video'
  if (tipo.startsWith('audio/') || ['mp3', 'm4a', 'ogg', 'opus', 'wav', 'aac', 'amr'].includes(ext)) return 'audio'
  return 'documento'
}

export function tamanhoLegivel(bytes) {
  const n = Number(bytes) || 0
  if (n < 1024 * 1024) return `${Math.max(1, Math.round(n / 1024))} KB`
  return `${(n / 1024 / 1024).toFixed(1).replace('.', ',')} MB`
}

// O motivo de não aceitar o arquivo, ou '' se está tudo certo.
export function recusaDoAnexo({ nome, tamanho }) {
  const n = Number(tamanho) || 0
  if (n <= 0) return `"${nome}" está vazio.`
  if (n > LIMITE_ANEXO_BYTES) {
    return `"${nome}" tem ${tamanhoLegivel(n)}. O limite é ${LIMITE_ANEXO_BYTES / 1024 / 1024} MB.`
  }
  return ''
}

// Em qual anexo o texto digitado vai como legenda. -1 = em nenhum, e ele sai
// como mensagem separada: áudio não tem legenda no WhatsApp (o texto sumiria
// sem aviso), e texto comprido demais não cabe nela.
export function anexoDaLegenda(anexos, texto) {
  const limpo = String(texto ?? '').trim()
  if (!limpo || limpo.length > LIMITE_LEGENDA) return -1
  return anexos.findIndex((a) => a.tipo !== 'audio')
}

// Onde o arquivo mora no bucket `whatsapp-midia`. A pasta é a conversa: é por
// ela que o banco decide quem pode ver (midia_whatsapp_permitida, migração 034).
export function caminhoDoAnexo(conversaId, id, nome) {
  return `mensagens/${conversaId}/envio-${id}.${extensaoDe(nome) || 'bin'}`
}

// O caminho volta do navegador na hora de enviar. Sem esta conferência, daria
// para mandar a um número o arquivo da conversa de outra pessoa.
export function caminhoEhDaConversa(caminho, conversaId) {
  const prefixo = `mensagens/${conversaId}/envio-`
  const c = String(caminho ?? '')
  return !!conversaId && c.startsWith(prefixo) && /^[0-9a-f-]{36}\.[a-z0-9]{1,5}$/.test(c.slice(prefixo.length))
}
