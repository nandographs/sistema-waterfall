// Separa um texto em pedaços, marcando os que são endereço de site:
// "veja https://x.com." → [{ texto: 'veja ' }, { texto: 'https://x.com', url: … }, { texto: '.' }]
//
// Só http, https e www. O `url` sempre começa com http(s), e é isso que impede
// uma mensagem recebida de virar um link "javascript:" clicável na tela.
export function partesComLinks(texto) {
  const s = String(texto ?? '')
  const partes = []
  let fim = 0
  for (const achado of s.matchAll(/(?:https?:\/\/|\bwww\.)[^\s<>"]+/gi)) {
    let link = achado[0]
    // A pontuação no fim é da frase, não do endereço. O parêntese só sai quando
    // não foi aberto dentro do próprio link.
    for (;;) {
      const ultimo = link.at(-1)
      const sobra = /[.,;:!?'*~\]}]/.test(ultimo)
        || (ultimo === ')' && link.split(')').length > link.split('(').length)
      if (!sobra) break
      link = link.slice(0, -1)
    }
    if (!/^(?:https?:\/\/|www\.)[^\s.]/i.test(link)) continue
    if (achado.index > fim) partes.push({ texto: s.slice(fim, achado.index) })
    partes.push({ texto: link, url: /^http/i.test(link) ? link : `https://${link}` })
    fim = achado.index + link.length
  }
  if (fim < s.length) partes.push({ texto: s.slice(fim) })
  return partes
}
