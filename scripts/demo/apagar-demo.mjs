// Tira a demonstração do banco: a carteira fictícia, o login `demo` e a
// unidade "Demonstração". Os dados reais não são tocados — tudo é filtrado
// pela unidade de demonstração.
//
//   node scripts/demo/apagar-demo.mjs

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { conectar, UNIDADE_DEMO, USUARIO_DEMO, apagarCarteira } from './comum.mjs'

const sb = conectar()

const { data: unidade } = await sb.from('unidades').select('id').eq('nome', UNIDADE_DEMO).maybeSingle()
if (unidade) console.log(`carteira apagada: ${await apagarCarteira(sb, unidade.id)} registros`)

await sb.from('produtos').delete().like('nome', '%(DEMO)')
console.log('produtos de teste apagados')

const { data: perfil } = await sb.from('perfis').select('user_id').eq('usuario', USUARIO_DEMO).maybeSingle()
if (perfil) {
  const { error } = await sb.auth.admin.deleteUser(perfil.user_id)
  if (error) throw new Error(`apagar login demo: ${error.message}`)
  console.log('login demo apagado')
}

if (unidade) {
  const { error } = await sb.from('unidades').delete().eq('id', unidade.id)
  if (error) throw new Error(`apagar unidade: ${error.message}`)
  console.log(`unidade "${UNIDADE_DEMO}" apagada`)
}

const acesso = path.join(path.dirname(fileURLToPath(import.meta.url)), '.acesso-demo.txt')
fs.rmSync(acesso, { force: true })
