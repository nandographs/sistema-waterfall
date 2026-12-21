import { useEffect, useState } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { Page, PageTitle, Card, Button, Badge, Empty, Aviso } from '../components/ui.jsx'
import { IconPlus } from '../components/icons.jsx'
import NovaCampanhaModal from '../components/NovaCampanhaModal.jsx'
import { carregarCampanhas, resumoDosDestinatarios, assinarCampanhas } from '../data/campanhas.js'
import { ROTULO_STATUS } from '../../supabase/functions/_compartilhado/campanhas.js'
import { formatarBrasilia } from '../../supabase/functions/_compartilhado/regras.js'

// A lista de campanhas: a mesma mensagem para vários contatos, uma de cada vez,
// com espera entre elas. Quem envia é o relógio no servidor — esta tela só
// mostra o andamento e se atualiza sozinha pelo Realtime.

export const COR_STATUS = {
  rascunho: 'slate', enviando: 'sky', pausada: 'amber', concluida: 'green', cancelada: 'red',
}

export default function Campanhas() {
  const navegar = useNavigate()
  const [lista, setLista] = useState(null)
  const [resumo, setResumo] = useState(new Map())
  const [falha, setFalha] = useState('')
  const [nova, setNova] = useState(false)

  useEffect(() => {
    let vivo = true
    let espera = null
    const ler = async () => {
      try {
        const campanhas = await carregarCampanhas()
        const contas = await resumoDosDestinatarios(campanhas.map((c) => c.id))
        if (!vivo) return
        setLista(campanhas)
        setResumo(contas)
        setFalha('')
      } catch (e) {
        if (vivo) setFalha(e.message || 'Não foi possível carregar as campanhas.')
      }
    }
    ler()
    // Cada envio muda uma linha: junta as mudanças de 2 s numa leitura só.
    const desligar = assinarCampanhas('', () => {
      clearTimeout(espera)
      espera = setTimeout(ler, 2000)
    })
    return () => { vivo = false; clearTimeout(espera); desligar() }
  }, [])

  return (
    <Page>
      <PageTitle
        subtitle="A mesma mensagem para vários contatos, uma de cada vez e com espera entre elas, para o WhatsApp não bloquear o número."
        action={<Button onClick={() => setNova(true)}><IconPlus size={16} /> Nova campanha</Button>}
      >
        Campanhas
      </PageTitle>

      {falha && <Aviso tipo="erro" className="mb-4">{falha}</Aviso>}

      <Card>
        {lista === null && !falha && <Empty>Carregando…</Empty>}
        {lista?.length === 0 && <Empty>Nenhuma campanha ainda. Crie a primeira em “Nova campanha”.</Empty>}
        {!!lista?.length && (
          <ul className="divide-y divide-slate-200">
            {lista.map((c) => {
              const r = resumo.get(c.id) ?? { total: 0, enviadas: 0, faltam: 0 }
              return (
                <li key={c.id}>
                  <Link
                    to={`/campanhas/${c.id}`}
                    className="flex flex-wrap items-center justify-between gap-x-6 gap-y-1 py-3.5 -mx-2 px-2 rounded-xl hover:bg-slate-100"
                  >
                    <div className="min-w-0">
                      <p className="text-[15px] font-medium text-slate-900 truncate">{c.nome}</p>
                      <p className="text-[13px] text-slate-500">Criada em {formatarBrasilia(c.criadoEm)}</p>
                    </div>
                    <div className="flex items-center gap-5">
                      <span className="text-[13px] text-slate-500 tnum">
                        {r.enviadas} de {r.total} enviadas{r.faltam && c.status !== 'cancelada' ? ` · faltam ${r.faltam}` : ''}
                      </span>
                      <Badge color={COR_STATUS[c.status]}>{ROTULO_STATUS[c.status]}</Badge>
                    </div>
                  </Link>
                </li>
              )
            })}
          </ul>
        )}
      </Card>

      <NovaCampanhaModal
        open={nova}
        onClose={() => setNova(false)}
        aoCriar={(id) => { setNova(false); navegar(`/campanhas/${id}`) }}
      />
    </Page>
  )
}
