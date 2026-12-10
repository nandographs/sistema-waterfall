// O que criar-demo.mjs e apagar-demo.mjs dividem: a conexão administrativa e a
// limpeza da carteira de demonstração.

import fs from 'node:fs'
import { createClient } from '@supabase/supabase-js'

export const UNIDADE_DEMO = 'Demonstração'
export const USUARIO_DEMO = 'demo'

export function conectar() {
  const env = Object.fromEntries(
    fs.readFileSync('.env', 'utf8').split(/\r?\n/)
      .filter((l) => l.includes('=') && !l.trim().startsWith('#'))
      .map((l) => [l.slice(0, l.indexOf('=')).trim(), l.slice(l.indexOf('=') + 1).trim()]),
  )
  if (!env.SUPABASE_SERVICE_ROLE_KEY) throw new Error('falta SUPABASE_SERVICE_ROLE_KEY no .env')
  return createClient(env.VITE_SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false } })
}

// Apaga TUDO o que pertence à unidade — e só a ela. O filtro é sempre
// `unidade_id = <demo>`: nada aqui alcança a carteira real.
//
// Antes de apagar, solta as referências cruzadas (serviço ↔ lançamento,
// reagendado de ↔ para, negócio ↔ venda), senão a ordem dos deletes esbarra
// nas chaves estrangeiras.
export async function apagarCarteira(sb, unidadeId) {
  if (!unidadeId) return 0
  const soltar = {
    agendamentos: { lancamento_id: null, reagendado_para_id: null, reagendado_de_id: null, equipamento_id: null,
      venda_id: null, venda_origem_id: null, origem_atividade_id: null },
    oportunidades: { venda_id: null, origem_atividade_id: null },
    vendas: { oportunidade_id: null, origem_atividade_id: null },
    atividades: { origem_atividade_id: null, agendamento_id: null, venda_id: null, oportunidade_id: null },
    lancamentos: { agendamento_id: null, venda_id: null },
  }
  for (const [tabela, campos] of Object.entries(soltar)) {
    const { error } = await sb.from(tabela).update(campos).eq('unidade_id', unidadeId)
    if (error) throw new Error(`soltar ${tabela}: ${error.message}`)
  }

  let total = 0
  for (const tabela of ['lancamentos', 'venda_itens', 'fotos', 'atividades', 'agendamentos',
    'equipamentos', 'oportunidades', 'vendas', 'clientes']) {
    const { count, error } = await sb.from(tabela).delete({ count: 'exact' }).eq('unidade_id', unidadeId)
    if (error) throw new Error(`apagar ${tabela}: ${error.message}`)
    total += count ?? 0
  }
  return total
}
