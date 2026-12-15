// Teste das regras dos anexos do WhatsApp e dos links nas mensagens.
// Não toca no banco nem na rede. Uso: node scripts/testar-anexos.mjs

import {
  tipoDoAnexo, recusaDoAnexo, anexoDaLegenda, caminhoDoAnexo, caminhoEhDaConversa,
  tamanhoLegivel, LIMITE_ANEXO_BYTES, LIMITE_LEGENDA,
} from '../supabase/functions/_compartilhado/anexos.js'
import { partesComLinks } from '../src/lib/links.js'

let falhas = 0
const eq = (a, b, msg) => {
  const certo = JSON.stringify(a) === JSON.stringify(b)
  console.log(`${certo ? 'ok ' : 'FALHOU'} ${msg}${certo ? '' : ` — esperado ${JSON.stringify(b)}, veio ${JSON.stringify(a)}`}`)
  if (!certo) falhas++
}

console.log('--- como cada arquivo sai ---')
eq(tipoDoAnexo({ nome: 'a.JPG', mime: 'image/jpeg' }), 'imagem', 'foto')
eq(tipoDoAnexo({ nome: 'a.mp4', mime: 'video/mp4' }), 'video', 'vídeo MP4')
eq(tipoDoAnexo({ nome: 'IMG_1.MOV', mime: 'video/quicktime' }), 'documento', 'MOV do iPhone: a Evolution recusaria como vídeo')
eq(tipoDoAnexo({ nome: 'a.gif', mime: 'image/gif' }), 'documento', 'GIF: recusaria como imagem')
eq(tipoDoAnexo({ nome: 'a.mp3', mime: 'audio/mpeg' }), 'audio', 'áudio')
eq(tipoDoAnexo({ nome: 'contrato.pdf', mime: 'application/pdf' }), 'documento', 'PDF')
eq(tipoDoAnexo({ nome: 'foto.png', mime: '' }), 'imagem', 'sem o tipo do navegador, vale a extensão')
eq(tipoDoAnexo({ nome: 'sem-extensao', mime: '' }), 'documento', 'desconhecido vai como documento')

console.log('--- tamanho ---')
eq(recusaDoAnexo({ nome: 'a', tamanho: LIMITE_ANEXO_BYTES }), '', 'no limite passa')
eq(recusaDoAnexo({ nome: 'v.mp4', tamanho: LIMITE_ANEXO_BYTES * 2 }), '"v.mp4" tem 100,0 MB. O limite é 50 MB.', 'acima do limite')
eq(recusaDoAnexo({ nome: 'a', tamanho: undefined }), '"a" está vazio.', 'vazio ou sem tamanho')
eq(tamanhoLegivel(300 * 1024), '300 KB', 'KB')

console.log('--- legenda ---')
const [audio, foto] = [{ tipo: 'audio' }, { tipo: 'imagem' }]
eq(anexoDaLegenda([foto, foto], 'oi'), 0, 'vai no primeiro')
eq(anexoDaLegenda([audio, foto], 'oi'), 1, 'pula o áudio, que não tem legenda')
eq(anexoDaLegenda([audio], 'oi'), -1, 'só áudio: o texto sai separado')
eq(anexoDaLegenda([foto], 'x'.repeat(LIMITE_LEGENDA + 1)), -1, 'texto comprido sai separado')
eq(anexoDaLegenda([foto], '  '), -1, 'sem texto')

console.log('--- o arquivo é da conversa ---')
const [minha, outra, id] = [1, 2, 3].map((n) => `${n}`.repeat(8) + '-1111-4111-8111-111111111111')
const caminho = caminhoDoAnexo(minha, id, 'Foto da pia.JPG')
eq(caminho, `mensagens/${minha}/envio-${id}.jpg`, 'o nome original não entra no caminho')
eq(caminhoDoAnexo(minha, id, '../../x'), `mensagens/${minha}/envio-${id}.bin`, 'nome malicioso')
eq(caminhoEhDaConversa(caminho, minha), true, 'da própria conversa')
eq(caminhoEhDaConversa(caminho, outra), false, 'de outra conversa')
eq(caminhoEhDaConversa(`mensagens/${minha}/../${outra}/envio-${id}.jpg`, minha), false, 'subindo de pasta')
eq(caminhoEhDaConversa(caminho, null), false, 'sem conversa')
eq(caminhoEhDaConversa(undefined, minha), false, 'sem caminho')

console.log('--- links no texto ---')
const links = (t) => partesComLinks(t).filter((p) => p.url).map((p) => p.url)
eq(partesComLinks('veja https://x.com/a?b=1.'), [
  { texto: 'veja ' }, { texto: 'https://x.com/a?b=1', url: 'https://x.com/a?b=1' }, { texto: '.' },
], 'o ponto final fica fora')
eq(links('www.site.com.br e http://b.com'), ['https://www.site.com.br', 'http://b.com'], 'www ganha https, e acha os dois')
eq(links('(https://pt.org/wiki/A_(b))'), ['https://pt.org/wiki/A_(b)'], 'parêntese do endereço fica, o da frase sai')
eq(links('javascript:alert(1) data:text/html,x'), [], 'só endereço de site vira link')
eq(links('às 14:30, R$ 1.500,00'), [], 'texto comum')
eq(partesComLinks(''), [], 'vazio')
for (const t of ['a https://x.com b', 'https://', 'www.', 'oi\nhttps://x.com/\nfim']) {
  eq(partesComLinks(t).map((p) => p.texto).join(''), t, `nada se perde: ${JSON.stringify(t)}`)
}

console.log(falhas ? `\n${falhas} FALHA(S)` : '\nTudo certo.')
process.exit(falhas ? 1 : 0)
