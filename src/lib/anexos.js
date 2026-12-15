// O arquivo escolhido na tela, pronto para sair pelo WhatsApp.
//
// As regras (o que é foto, o que vai como documento, o tamanho máximo) moram em
// `_compartilhado/anexos.js`, junto das Edge Functions. Aqui fica só o que
// precisa do navegador: encolher a foto.

import { comprimir } from './imagem.js'
import { tipoDoAnexo, recusaDoAnexo } from '../../supabase/functions/_compartilhado/anexos.js'

// Devolve { id, arquivo, nome, tipo, previa } ou lança com o motivo da recusa.
// `previa` é um endereço local do navegador; quem usa solta com revokeObjectURL.
export async function prepararAnexo(original) {
  let arquivo = original
  let nome = original.name || 'arquivo'
  let tipo = tipoDoAnexo({ nome, mime: original.type })

  // Toda foto vira JPG menor, inclusive o HEIC do iPhone quando o navegador sabe
  // abrir. Se não souber, ela segue como documento: chega do mesmo jeito.
  if (tipo === 'imagem' || /\.(heic|heif)$/i.test(nome)) {
    try {
      const menor = await comprimir(original, { maxSizeMB: 1 })
      nome = `${nome.replace(/\.[^.]+$/, '')}.jpg`
      arquivo = new File([menor], nome, { type: 'image/jpeg' })
      tipo = 'imagem'
    } catch {
      tipo = 'documento'
    }
  }

  const recusa = recusaDoAnexo({ nome, tamanho: arquivo.size })
  if (recusa) throw new Error(recusa)

  const previa = tipo === 'imagem' || tipo === 'video' ? URL.createObjectURL(arquivo) : ''
  return { id: crypto.randomUUID(), arquivo, nome, tipo, previa }
}
