import { useEffect, useMemo, useState } from 'react'
import { Modal, Field, Button, Aviso, Segmentos, inputCls, notificar } from './ui.jsx'
import { numerosWhatsapp, numeroEmUso, funisOrdenados, etapasDoFunil } from '../data/repository.js'
import { carregarDescadastros, publicoDasConversas, nomeDaConversa, criarCampanha } from '../data/campanhas.js'
import { formatarE164 } from '../lib/telefone.js'
import { lerListaDeContatos, LIMITE_LISTA } from '../../supabase/functions/_compartilhado/campanhas.js'
import { finalDoNumero } from '../../supabase/functions/_compartilhado/regras.js'

// Criar a campanha: nome, por qual número sai e quem recebe.
//
// O público vem de dois lugares:
//   * as conversas do número, com filtros — quem já conversou com você;
//   * uma lista colada ou em CSV — exige confirmar o consentimento (LGPD).
// Antes de criar, a tela mostra quantas pessoas vão receber e as 20 primeiras.
// O texto, a foto e o ritmo vêm depois, na tela da campanha.

const FILTROS_VAZIOS = { vinculo: 'todos', situacao: 'todas', funilId: '', etapa: '', dias: '' }

export default function NovaCampanhaModal({ open, onClose, aoCriar }) {
  const [nome, setNome] = useState('')
  const [numeros, setNumeros] = useState(null)
  const [instancia, setInstancia] = useState('')
  const [origem, setOrigem] = useState('conversas')
  const [filtros, setFiltros] = useState(FILTROS_VAZIOS)
  const [descadastros, setDescadastros] = useState(null)
  const [textoLista, setTextoLista] = useState('')
  const [consentimento, setConsentimento] = useState(false)
  const [criando, setCriando] = useState(false)
  const [falha, setFalha] = useState('')

  // Ao abrir: os números que a pessoa pode usar e quem já pediu para sair.
  useEffect(() => {
    if (!open) return
    setNome(''); setOrigem('conversas'); setFiltros(FILTROS_VAZIOS)
    setTextoLista(''); setConsentimento(false); setFalha('')
    numerosWhatsapp()
      .then((r) => {
        setNumeros(r.numeros ?? [])
        const emUso = (r.numeros ?? []).find((n) => n.instancia === numeroEmUso())
        setInstancia(emUso?.instancia ?? r.meu ?? r.numeros?.[0]?.instancia ?? '')
      })
      .catch((e) => setFalha(e.message))
    carregarDescadastros().then(setDescadastros).catch(() => setDescadastros(new Set()))
  }, [open])

  const doFiltro = (campo) => (valor) =>
    setFiltros((f) => ({ ...f, [campo]: valor, ...(campo === 'funilId' ? { etapa: '' } : {}) }))

  const publico = useMemo(
    () => (origem === 'conversas' && instancia && descadastros
      ? publicoDasConversas(instancia, filtros, descadastros)
      : []),
    [origem, instancia, filtros, descadastros],
  )
  const lista = useMemo(() => lerListaDeContatos(textoLista), [textoLista])

  async function lerArquivo(e) {
    const arquivo = e.target.files?.[0]
    e.target.value = ''
    if (!arquivo) return
    if (arquivo.size > 2 * 1024 * 1024) { setFalha('O arquivo passou de 2 MB.'); return }
    setTextoLista(await arquivo.text())
  }

  const total = origem === 'conversas' ? publico.length : lista.contatos.length
  const previa = origem === 'conversas'
    ? publico.slice(0, 20).map((c) => ({ chave: c.id, nome: nomeDaConversa(c), numero: c.numero }))
    : lista.contatos.slice(0, 20).map((c) => ({ chave: c.telefone, nome: c.nome, numero: c.telefone }))
  const listaGrandeDemais = origem === 'lista' && total > LIMITE_LISTA
  const podeCriar = nome.trim() && instancia && total > 0 && !listaGrandeDemais &&
    (origem === 'conversas' || consentimento) && !criando

  async function criar() {
    setCriando(true)
    setFalha('')
    try {
      const corpo = origem === 'conversas'
        ? { nome: nome.trim(), instancia, origem, conversaIds: publico.map((c) => c.id), publico: filtros }
        : { nome: nome.trim(), instancia, origem, lista: lista.contatos, consentimento: true }
      const r = await criarCampanha(corpo)
      const fora = [
        r.descadastrados && `${r.descadastrados} pediram para não receber`,
        r.semNumero && `${r.semNumero} sem número válido`,
      ].filter(Boolean).join(', ')
      notificar(`Campanha criada com ${r.total} contatos${fora ? ` (ficaram de fora: ${fora})` : ''}.`)
      aoCriar(r.id)
    } catch (e) {
      setFalha(e.message)
    } finally {
      setCriando(false)
    }
  }

  const funis = funisOrdenados()
  const etapas = filtros.funilId ? etapasDoFunil(filtros.funilId) : []

  return (
    <Modal title="Nova campanha" open={open} onClose={onClose} size="wide">
      <div className="space-y-4">
        <Field label="Nome da campanha (só você vê)">
          <input className={inputCls} value={nome} maxLength={120} onChange={(e) => setNome(e.target.value)}
            placeholder="Ex.: Troca de refil — dezembro" />
        </Field>

        {numeros?.length > 1 && (
          <Field label="Sai pelo número">
            <select className={inputCls} value={instancia} onChange={(e) => setInstancia(e.target.value)}>
              {numeros.map((n) => (
                <option key={n.instancia} value={n.instancia}>
                  {n.meu ? 'Meu número' : n.dono}{n.numero ? ` · ${formatarE164(n.numero)}` : ''}{n.conectado ? '' : ' (desconectado)'}
                </option>
              ))}
            </select>
          </Field>
        )}
        {numeros?.length === 0 && (
          <Aviso tipo="alerta">Você ainda não conectou um número de WhatsApp. Conecte na tela do WhatsApp antes.</Aviso>
        )}

        <Segmentos
          aria-label="De onde vêm os contatos"
          opcoes={[['conversas', 'Contatos do WhatsApp'], ['lista', 'Importar lista']]}
          valor={origem}
          onChange={setOrigem}
        />

        {origem === 'conversas' ? (
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Quem">
              <select className={inputCls} value={filtros.vinculo} onChange={(e) => doFiltro('vinculo')(e.target.value)}>
                <option value="todos">Todos que conversaram</option>
                <option value="clientes">Só clientes cadastrados</option>
                <option value="leads">Só contatos sem cadastro</option>
              </select>
            </Field>
            <Field label="Situação do negócio">
              <select className={inputCls} value={filtros.situacao} onChange={(e) => doFiltro('situacao')(e.target.value)}>
                <option value="todas">Qualquer</option>
                <option value="aberto">Negócio em andamento</option>
                <option value="ganho">Comprou (ganho)</option>
                <option value="perdido">Não comprou (perdido)</option>
                <option value="sem">Sem negócio</option>
              </select>
            </Field>
            <Field label="Funil">
              <select className={inputCls} value={filtros.funilId} onChange={(e) => doFiltro('funilId')(e.target.value)}>
                <option value="">Qualquer funil</option>
                {funis.map((f) => <option key={f.id} value={f.id}>{f.nome}</option>)}
              </select>
            </Field>
            <Field label="Etapa">
              <select className={inputCls} value={filtros.etapa} disabled={!filtros.funilId}
                onChange={(e) => doFiltro('etapa')(e.target.value)}>
                <option value="">Qualquer etapa</option>
                {etapas.map((e) => <option key={e.id} value={e.chave}>{e.nome}</option>)}
              </select>
            </Field>
            <Field label="Conversou nos últimos (dias)">
              <input className={inputCls} inputMode="numeric" value={filtros.dias} placeholder="Qualquer época"
                onChange={(e) => doFiltro('dias')(e.target.value.replace(/\D/g, '').slice(0, 4))} />
            </Field>
          </div>
        ) : (
          <div className="space-y-3">
            <Field label="Cole a lista (telefone e nome, um por linha) ou escolha um arquivo CSV">
              <textarea className={`${inputCls} min-h-32 font-mono`} value={textoLista}
                onChange={(e) => setTextoLista(e.target.value)}
                placeholder={'(46) 99999-0016;Maria\n(46) 98888-0017;João'} />
            </Field>
            <input type="file" accept=".csv,.txt,text/csv,text/plain" onChange={lerArquivo}
              className="text-[13px] text-slate-500 file:mr-3 file:rounded-full file:border file:border-slate-400 file:bg-transparent file:px-3 file:py-1.5 file:text-[13px] file:text-slate-900 cursor-pointer" />
            {(lista.invalidas > 0 || lista.repetidos > 0) && (
              <p className="text-[13px] text-slate-500">
                {[lista.invalidas && `${lista.invalidas} linha(s) sem telefone válido`,
                  lista.repetidos && `${lista.repetidos} repetido(s)`].filter(Boolean).join(' · ')} — ficam de fora.
              </p>
            )}
            {listaGrandeDemais && <Aviso tipo="erro">A lista tem {total} números. O limite é {LIMITE_LISTA}.</Aviso>}
            <label className="flex items-start gap-2.5 text-[14px] text-slate-700 cursor-pointer">
              <input type="checkbox" className="mt-1" checked={consentimento} onChange={(e) => setConsentimento(e.target.checked)} />
              <span>Esses contatos autorizaram receber minhas mensagens pelo WhatsApp.</span>
            </label>
          </div>
        )}

        <div className="rounded-xl border border-slate-200 px-4 py-3">
          <p className="text-[15px] font-medium text-slate-900">
            {origem === 'conversas' && !descadastros ? 'Contando…' : `${total} ${total === 1 ? 'pessoa vai' : 'pessoas vão'} receber`}
          </p>
          {previa.length > 0 && (
            <p className="mt-1 text-[13px] text-slate-500 leading-relaxed">
              {previa.map((p) => `${p.nome || 'Sem nome'} ${finalDoNumero(p.numero)}`).join(' · ')}
              {total > previa.length ? ` e mais ${total - previa.length}` : ''}
            </p>
          )}
          <p className="mt-1 text-[12px] text-slate-400">
            Quem já pediu para não receber fica de fora sozinho.
          </p>
        </div>

        {falha && <Aviso tipo="erro">{falha}</Aviso>}

        <div className="flex justify-end gap-2">
          <Button variant="secondary" onClick={onClose}>Cancelar</Button>
          <Button onClick={criar} disabled={!podeCriar}>{criando ? 'Criando…' : 'Criar campanha'}</Button>
        </div>
      </div>
    </Modal>
  )
}
