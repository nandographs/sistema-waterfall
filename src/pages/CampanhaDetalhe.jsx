import { useEffect, useRef, useState } from 'react'
import { Link, useNavigate, useParams } from 'react-router-dom'
import {
  Page, PageTitle, Card, Button, Badge, Empty, Aviso, Field, Modal, Segmentos, inputCls, notificar,
  usePaginacao, Paginacao,
} from '../components/ui.jsx'
import { IconChevronLeft, IconImage, IconX } from '../components/icons.jsx'
import { COR_STATUS } from './Campanhas.jsx'
import {
  carregarCampanha, carregarDestinatarios, assinarCampanhas, contarAndamento,
  salvarCampanha, controlarCampanha, trocarImagemCampanha, tirarImagemCampanha,
} from '../data/campanhas.js'
import { assinarUrl, BUCKET_WHATSAPP } from '../lib/imagem.js'
import {
  ROTULO_STATUS, ROTULO_DESTINATARIO, LIMITE_VERSOES, LIMITE_TEXTO_VERSAO, LIMITE_IMAGEM_BYTES, TIPOS_IMAGEM,
  HORARIO_COMERCIAL, TEXTO_INICIAL, montarTexto, versoesValidas, validarRitmo, dentroDoHorarioComercial,
  inicioDoDia, podeEditarTexto, podeTrocarImagem, podeCancelar, podeExcluir,
} from '../../supabase/functions/_compartilhado/campanhas.js'
import { formatarBrasilia, finalDoNumero } from '../../supabase/functions/_compartilhado/regras.js'

// Uma campanha: o texto (até 3 versões), a foto, o ritmo, os botões de
// controle e o andamento. O andamento se atualiza sozinho pelo Realtime, a
// cada mensagem que o relógio manda.

const COR_DESTINATARIO = { pendente: 'slate', enviando: 'sky', enviada: 'green', erro: 'red', ignorado: 'amber' }

const formDe = (c) => ({
  nome: c.nome,
  variacoes: c.variacoes?.length ? [...c.variacoes] : [TEXTO_INICIAL],
  intervaloMin: String(c.intervaloMin),
  intervaloMax: String(c.intervaloMax),
  limiteDiario: String(c.limiteDiario),
  soHorarioComercial: c.soHorarioComercial,
  rodapeSaida: c.rodapeSaida,
})

function Numero({ rotulo, valor, cor = 'text-slate-900' }) {
  return (
    <div className="rounded-xl border border-slate-200 px-4 py-3">
      <p className="text-[12px] font-medium text-slate-500">{rotulo}</p>
      <p className={`text-[1.5rem] font-semibold tnum ${cor}`}>{valor}</p>
    </div>
  )
}

export default function CampanhaDetalhe() {
  const { id } = useParams()
  const navegar = useNavigate()
  const [campanha, setCampanha] = useState(undefined)
  const [destinatarios, setDestinatarios] = useState([])
  const [form, setForm] = useState(null)
  const [alterado, setAlterado] = useState(false)
  const [ocupado, setOcupado] = useState('')
  const [falha, setFalha] = useState('')
  const [urlImagem, setUrlImagem] = useState('')
  const [confirmar, setConfirmar] = useState('')
  const [filtro, setFiltro] = useState('todos')
  const alteradoRef = useRef(false)
  alteradoRef.current = alterado

  useEffect(() => {
    let vivo = true
    let espera = null
    const ler = async () => {
      try {
        const [c, d] = await Promise.all([carregarCampanha(id), carregarDestinatarios(id)])
        if (!vivo) return
        setCampanha(c)
        setDestinatarios(d)
        // Não apaga o que a pessoa está digitando quando o relógio manda uma
        // mensagem e a tela relê.
        if (c && !alteradoRef.current) setForm(formDe(c))
      } catch (e) {
        if (vivo) setFalha(e.message || 'Não foi possível carregar a campanha.')
      }
    }
    ler()
    const desligar = assinarCampanhas(id, () => {
      clearTimeout(espera)
      espera = setTimeout(ler, 1500)
    })
    return () => { vivo = false; clearTimeout(espera); desligar() }
  }, [id])

  useEffect(() => {
    if (!campanha?.midiaPath) { setUrlImagem(''); return }
    assinarUrl(campanha.midiaPath, BUCKET_WHATSAPP).then(setUrlImagem).catch(() => setUrlImagem(''))
  }, [campanha?.midiaPath])

  const lista = destinatarios.filter((d) =>
    filtro === 'todos' ? true
      : filtro === 'fila' ? d.status === 'pendente' || d.status === 'enviando'
        : filtro === 'responderam' ? !!d.respondidoEm
          : d.status === filtro)
  const { visiveis, barra } = usePaginacao(lista, { reiniciarCom: filtro })

  if (campanha === undefined) return <Page><Empty>{falha || 'Carregando…'}</Empty></Page>
  if (campanha === null) {
    return <Page><Empty>Campanha não encontrada. <Link className="text-blue-600" to="/campanhas">Voltar</Link></Empty></Page>
  }

  const status = campanha.status
  const editavel = podeEditarTexto(status)
  const n = contarAndamento(destinatarios)
  const mudar = (campo, valor) => { setForm((f) => ({ ...f, [campo]: valor })); setAlterado(true) }
  const mudarVersao = (i, valor) => mudar('variacoes', form.variacoes.map((v, j) => (j === i ? valor : v)))

  const ritmo = form ? validarRitmo(form) : {}
  const versoes = form ? versoesValidas(form.variacoes) : []
  const exemplo = versoes[0] ? montarTexto(versoes[0], 'Maria', form.rodapeSaida) : ''

  async function executar(rotulo, tarefa) {
    setOcupado(rotulo)
    setFalha('')
    try {
      await tarefa()
    } catch (e) {
      setFalha(e.message)
    } finally {
      setOcupado('')
    }
  }

  async function salvar() {
    if (ritmo.erro) throw new Error(ritmo.erro)
    const salva = await salvarCampanha(id, {
      nome: form.nome,
      variacoes: form.variacoes,
      intervaloMin: ritmo.intervaloMin,
      intervaloMax: ritmo.intervaloMax,
      limiteDiario: ritmo.limiteDiario,
      soHorarioComercial: form.soHorarioComercial,
      rodapeSaida: form.rodapeSaida,
    })
    setCampanha(salva)
    setForm(formDe(salva))
    setAlterado(false)
  }

  const controlar = (acao, aviso) => executar(acao, async () => {
    if (alterado && (acao === 'iniciar' || acao === 'retomar')) await salvar()
    const c = await controlarCampanha(id, acao)
    if (acao === 'excluir') {
      notificar('Campanha excluída.')
      navegar('/campanhas')
      return
    }
    if (c) setCampanha(c)
    setDestinatarios(await carregarDestinatarios(id))
    if (aviso) notificar(aviso)
  })

  async function escolherImagem(e) {
    const arquivo = e.target.files?.[0]
    e.target.value = ''
    if (!arquivo) return
    if (!TIPOS_IMAGEM.includes(arquivo.type)) { setFalha('A foto precisa ser JPG, PNG ou WebP.'); return }
    if (arquivo.size > LIMITE_IMAGEM_BYTES) { setFalha('A foto precisa ter até 5 MB.'); return }
    executar('imagem', async () => setCampanha(await trocarImagemCampanha(id, arquivo)))
  }

  // Por que a campanha "enviando" não está enviando agora.
  const enviadasHoje = destinatarios.filter((d) => d.enviadoEm && new Date(d.enviadoEm) >= inicioDoDia()).length
  const esperando = status !== 'enviando' ? ''
    : campanha.soHorarioComercial && !dentroDoHorarioComercial()
      ? `Fora do horário comercial (${HORARIO_COMERCIAL}). Volta a enviar sozinha quando abrir.`
      : enviadasHoje >= campanha.limiteDiario
        ? `Chegou ao limite de ${campanha.limiteDiario} por dia. Continua amanhã.`
        : campanha.proximoEnvioEm && new Date(campanha.proximoEnvioEm) > new Date()
          ? `Próximo envio por volta de ${formatarBrasilia(campanha.proximoEnvioEm)}.`
          : 'Enviando…'

  return (
    <Page>
      <Link to="/campanhas" className="inline-flex items-center gap-1 text-[13px] text-slate-500 hover:text-slate-900 mb-3">
        <IconChevronLeft size={16} /> Campanhas
      </Link>
      <PageTitle
        subtitle={<span className="inline-flex items-center gap-3">
          <Badge color={COR_STATUS[status]}>{ROTULO_STATUS[status]}</Badge>
          <span>{destinatarios.length} contatos</span>
        </span>}
        action={
          <div className="flex flex-wrap gap-2">
            {status === 'rascunho' && (
              <Button onClick={() => controlar('iniciar', 'Campanha iniciada. O primeiro envio sai em até 1 minuto.')}
                disabled={!!ocupado || !versoes.length || !!ritmo.erro}>
                {ocupado === 'iniciar' ? 'Iniciando…' : 'Iniciar'}
              </Button>
            )}
            {status === 'enviando' && (
              <Button variant="secondary" onClick={() => controlar('pausar', 'Campanha pausada.')} disabled={!!ocupado}>
                Pausar
              </Button>
            )}
            {status === 'pausada' && (
              <Button onClick={() => controlar('retomar', 'Campanha retomada.')} disabled={!!ocupado || !versoes.length || !!ritmo.erro}>
                Retomar
              </Button>
            )}
            {podeCancelar(status) && (
              <Button variant="danger" onClick={() => setConfirmar('cancelar')} disabled={!!ocupado}>Cancelar</Button>
            )}
            {podeExcluir(status) && (
              <Button variant="danger" onClick={() => setConfirmar('excluir')} disabled={!!ocupado}>Excluir</Button>
            )}
          </div>
        }
      >
        {campanha.nome}
      </PageTitle>

      <div className="space-y-4">
        {falha && <Aviso tipo="erro">{falha}</Aviso>}
        {status === 'pausada' && campanha.motivoPausa && <Aviso tipo="alerta">Pausada sozinha: {campanha.motivoPausa}</Aviso>}
        {esperando && <Aviso>{esperando}</Aviso>}
        {status === 'enviando' && (
          <Aviso>Para mudar o texto ou o ritmo, pause a campanha antes.</Aviso>
        )}

        <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,22rem)]">
          <Card title="Mensagem">
            {form && (
              <div className="space-y-4">
                {editavel && (
                  <Field label="Nome da campanha">
                    <input className={inputCls} value={form.nome} maxLength={120} onChange={(e) => mudar('nome', e.target.value)} />
                  </Field>
                )}
                <p className="text-[13px] text-slate-500">
                  Escreva até {LIMITE_VERSOES} versões: cada pessoa recebe uma, sorteada. Mandar tudo igual chama a atenção do
                  WhatsApp. <code className="text-slate-700">{'{{nome}}'}</code> vira o primeiro nome da pessoa.
                </p>
                {form.variacoes.map((v, i) => (
                  <div key={i}>
                    <div className="flex items-center justify-between mb-1.5">
                      <span className="text-[13px] font-medium text-slate-500">Versão {i + 1}</span>
                      <span className="flex items-center gap-3">
                        <span className="text-[12px] text-slate-400 tnum">{v.length}/{LIMITE_TEXTO_VERSAO}</span>
                        {editavel && form.variacoes.length > 1 && (
                          <button type="button" className="text-slate-400 hover:text-red-600 cursor-pointer" aria-label={`Tirar a versão ${i + 1}`}
                            onClick={() => mudar('variacoes', form.variacoes.filter((_, j) => j !== i))}>
                            <IconX size={16} />
                          </button>
                        )}
                      </span>
                    </div>
                    <textarea className={`${inputCls} min-h-28`} value={v} maxLength={LIMITE_TEXTO_VERSAO} disabled={!editavel}
                      onChange={(e) => mudarVersao(i, e.target.value)} />
                  </div>
                ))}
                {editavel && form.variacoes.length < LIMITE_VERSOES && (
                  <Button variant="secondary" onClick={() => mudar('variacoes', [...form.variacoes, ''])}>Adicionar versão</Button>
                )}

                <div>
                  <span className="block text-[13px] font-medium text-slate-500 mb-1.5">Foto (opcional — a mensagem vira a legenda)</span>
                  {urlImagem ? (
                    <div className="flex items-start gap-3">
                      <img src={urlImagem} alt="" className="h-28 w-28 rounded-xl object-cover border border-slate-200" />
                      {podeTrocarImagem(status) && (
                        <Button variant="secondary" disabled={!!ocupado}
                          onClick={() => executar('imagem', async () => setCampanha(await tirarImagemCampanha(id)))}>
                          Tirar foto
                        </Button>
                      )}
                    </div>
                  ) : podeTrocarImagem(status) ? (
                    <label className="inline-flex items-center gap-2 rounded-full border border-slate-400 px-4 py-2 text-sm cursor-pointer hover:bg-slate-100">
                      <IconImage size={16} /> {ocupado === 'imagem' ? 'Enviando…' : 'Escolher foto (JPG, PNG ou WebP, até 5 MB)'}
                      <input type="file" accept={TIPOS_IMAGEM.join(',')} className="hidden" onChange={escolherImagem} disabled={!!ocupado} />
                    </label>
                  ) : (
                    <p className="text-[13px] text-slate-400">Sem foto. (A foto só pode ser escolhida em rascunho.)</p>
                  )}
                </div>

                {exemplo && (
                  <div>
                    <span className="block text-[13px] font-medium text-slate-500 mb-1.5">Como chega (exemplo com “Maria”)</span>
                    <p className="whitespace-pre-wrap rounded-xl bg-slate-100 px-4 py-3 text-[14px] text-slate-900">{exemplo}</p>
                  </div>
                )}
              </div>
            )}
          </Card>

          <Card title="Ritmo">
            {form && (
              <div className="space-y-4">
                <div className="grid grid-cols-2 gap-3">
                  <Field label="Espera mínima (s)">
                    <input className={inputCls} inputMode="numeric" value={form.intervaloMin} disabled={!editavel}
                      onChange={(e) => mudar('intervaloMin', e.target.value.replace(/\D/g, '').slice(0, 4))} />
                  </Field>
                  <Field label="Espera máxima (s)">
                    <input className={inputCls} inputMode="numeric" value={form.intervaloMax} disabled={!editavel}
                      onChange={(e) => mudar('intervaloMax', e.target.value.replace(/\D/g, '').slice(0, 4))} />
                  </Field>
                </div>
                <Field label="Limite por dia">
                  <input className={inputCls} inputMode="numeric" value={form.limiteDiario} disabled={!editavel}
                    onChange={(e) => mudar('limiteDiario', e.target.value.replace(/\D/g, '').slice(0, 4))} />
                </Field>
                {editavel && ritmo.erro && <Aviso tipo="erro">{ritmo.erro}</Aviso>}
                <label className="flex items-start gap-2.5 text-[14px] text-slate-700 cursor-pointer">
                  <input type="checkbox" className="mt-1" checked={form.soHorarioComercial} disabled={!editavel}
                    onChange={(e) => mudar('soHorarioComercial', e.target.checked)} />
                  <span>Só no horário comercial <span className="text-slate-400">({HORARIO_COMERCIAL})</span></span>
                </label>
                <label className="flex items-start gap-2.5 text-[14px] text-slate-700 cursor-pointer">
                  <input type="checkbox" className="mt-1" checked={form.rodapeSaida} disabled={!editavel}
                    onChange={(e) => mudar('rodapeSaida', e.target.checked)} />
                  <span>Incluir “Responda SAIR para não receber mais”</span>
                </label>
                <p className="text-[12px] text-slate-400">
                  Entre um envio e outro o sistema espera um tempo sorteado nesse intervalo, nunca menos de 30 s.
                  5 erros seguidos pausam a campanha sozinha.
                </p>
                {editavel && (
                  <Button onClick={() => executar('salvar', async () => { await salvar(); notificar('Campanha salva.') })}
                    disabled={!alterado || !!ocupado || !!ritmo.erro} className="w-full">
                    {ocupado === 'salvar' ? 'Salvando…' : 'Salvar alterações'}
                  </Button>
                )}
              </div>
            )}
          </Card>
        </div>

        <Card title="Andamento">
          <div className="grid gap-3 grid-cols-2 sm:grid-cols-4 lg:grid-cols-7 mb-5">
            <Numero rotulo="Faltam" valor={n.faltam} />
            <Numero rotulo="Enviadas" valor={n.enviadas} />
            <Numero rotulo="Entregues" valor={n.entregues} />
            <Numero rotulo="Lidas" valor={n.lidas} />
            <Numero rotulo="Responderam" valor={n.responderam} cor="text-emerald-600" />
            <Numero rotulo="Com erro" valor={n.erros} cor={n.erros ? 'text-red-600' : 'text-slate-900'} />
            <Numero rotulo="Ignoradas" valor={n.ignorados} />
          </div>

          <Segmentos
            className="mb-3 max-w-full overflow-x-auto"
            aria-label="Filtrar destinatários"
            opcoes={[['todos', 'Todos'], ['fila', 'Na fila'], ['enviada', 'Enviadas'], ['responderam', 'Responderam'],
              ['erro', 'Com erro'], ['ignorado', 'Ignorados']]}
            valor={filtro}
            onChange={setFiltro}
          />

          {lista.length === 0 ? <Empty>Ninguém aqui.</Empty> : (
            <ul className="divide-y divide-slate-200">
              {visiveis.map((d) => (
                <li key={d.id} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 py-2.5">
                  <div className="min-w-0">
                    <p className="text-[14px] text-slate-900 truncate">
                      {d.nome || 'Sem nome'} <span className="text-slate-400 tnum">{finalDoNumero(d.numero)}</span>
                    </p>
                    {d.erro && <p className="text-[12px] text-slate-500">{d.erro}</p>}
                  </div>
                  <div className="flex items-center gap-4 text-[12px] text-slate-500">
                    {d.enviadoEm && <span className="tnum">{formatarBrasilia(d.enviadoEm)}</span>}
                    {d.statusMensagem === 'lida' && <span>Lida</span>}
                    {d.statusMensagem === 'entregue' && <span>Entregue</span>}
                    {d.respondidoEm && <Badge color="green">Respondeu</Badge>}
                    <Badge color={COR_DESTINATARIO[d.status]}>{ROTULO_DESTINATARIO[d.status]}</Badge>
                  </div>
                </li>
              ))}
            </ul>
          )}
          <Paginacao {...barra} />
        </Card>
      </div>

      <Modal
        title={confirmar === 'excluir' ? 'Excluir a campanha?' : 'Cancelar a campanha?'}
        open={!!confirmar}
        onClose={() => setConfirmar('')}
        fecharNoFundo
      >
        <p className="text-[15px] text-slate-600 mb-5">
          {confirmar === 'excluir'
            ? 'A campanha e a lista de contatos dela somem. As mensagens que já saíram continuam nas conversas.'
            : 'Quem ainda não recebeu não vai receber. Não dá para retomar uma campanha cancelada.'}
        </p>
        <div className="flex justify-end gap-2">
          <Button variant="secondary" onClick={() => setConfirmar('')}>Voltar</Button>
          <Button variant="danger" onClick={() => {
            const acao = confirmar
            setConfirmar('')
            controlar(acao, acao === 'cancelar' ? 'Campanha cancelada.' : '')
          }}>
            {confirmar === 'excluir' ? 'Excluir' : 'Cancelar campanha'}
          </Button>
        </div>
      </Modal>
    </Page>
  )
}
