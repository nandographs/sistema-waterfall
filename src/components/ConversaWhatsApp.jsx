import { useEffect, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import { MODELOS_MENSAGEM, aplicarModelo } from '../data/mensagens.js'
import { rotuloRelativo, diaCurto, diaDoInstante, horaDoInstante } from '../lib/datas.js'
import { usuarioAtual } from '../lib/auth.js'
import { Button, inputCls } from './ui.jsx'
import { AvatarContato } from './Avatar.jsx'
import { IconMais, IconCheck, IconFileText, IconClock, IconAlert, IconX, IconClipe } from './icons.jsx'
import { prepararAnexo } from '../lib/anexos.js'
import { partesComLinks } from '../lib/links.js'
import {
  carregarAgendadas, agendarMensagem, cancelarAgendada, assinarAgendadas,
} from '../data/repository.js'
import {
  proximaHoraCheia, paraCampoBrasilia, formatarBrasilia, validarAgendamento,
} from '../../supabase/functions/_compartilhado/regras.js'
import { LIMITE_ANEXOS, anexoDaLegenda, tamanhoLegivel } from '../../supabase/functions/_compartilhado/anexos.js'

// Foto do contato na conversa. O desenho é o `AvatarContato` (compartilhado com
// os cartões do funil e a ficha do cliente); aqui só traduzimos uma conversa
// para o que ele espera.
//
// Qual foto aparece — a do cadastro, senão a do perfil do WhatsApp — é decisão
// do `fotoDoContato`, no repositório. As duas já vêm no cache com a URL
// assinada (ver carregarDados): nenhum download novo acontece por aqui.
export function AvatarConversa({ conversa, size = 40 }) {
  return (
    <AvatarContato
      clienteId={conversa.clienteId}
      conversaId={conversa.id}
      telefone={conversa.numero}
      nome={conversa.clienteNome || conversa.nomeWhatsapp || ''}
      size={size}
    />
  )
}

// Separador de dia entre os balões — "Hoje", "Ontem" ou a data. Sem ele uma
// conversa de três dias vira um bloco só e você perde a noção de quando as
// coisas foram ditas.
function SeparadorDeDia({ dia }) {
  return (
    <div className="flex items-center gap-3 py-1">
      <span className="h-px flex-1 bg-slate-200" />
      <span className="text-[11px] font-semibold text-slate-400">
        {rotuloRelativo(dia) || diaCurto(dia)}
      </span>
      <span className="h-px flex-1 bg-slate-200" />
    </div>
  )
}

// Estado de entrega, só nas mensagens que saíram — igual ao WhatsApp, onde o
// tique é a resposta para "ele viu?".
function StatusEntrega({ status }) {
  if (status === 'falhou') return <span className="text-[10px] font-semibold text-red-200">falhou</span>
  const lida = status === 'lida'
  const entregue = lida || status === 'entregue'
  return (
    <span className={`inline-flex -space-x-1.5 ${lida ? 'opacity-100' : 'opacity-70'}`} title={status}>
      <IconCheck size={12} />
      {entregue && <IconCheck size={12} />}
    </span>
  )
}

const TIPOS_COM_MIDIA = ['imagem', 'audio', 'video', 'documento']
const NOME_DA_MIDIA = { imagem: 'Foto', audio: 'Áudio', video: 'Vídeo', documento: 'Documento' }

// Quanto tempo a tela espera o arquivo antes de desistir de "carregando".
// A mídia é baixada em segundo plano pelo webhook e costuma chegar em segundos.
// Passado isso sem arquivo e sem erro registrado, ela não vem mais — é o caso
// das fotos e áudios que chegaram ANTES de o sistema saber baixar mídia, que
// sem este corte ficariam girando para sempre.
const ESPERA_DA_MIDIA_MS = 5 * 60 * 1000

function Midia({ mensagem, saiu }) {
  const url = mensagem.midiaUrl
  const nome = NOME_DA_MIDIA[mensagem.tipo] ?? 'Arquivo'

  if (!url) {
    const falhou = String(mensagem.erro || '').startsWith('mídia:')
    const recente = Date.now() - new Date(mensagem.criadoEm || mensagem.ocorridoEm).getTime() < ESPERA_DA_MIDIA_MS
    const aguardando = !falhou && !mensagem.midiaPath && recente
    return (
      <p
        className={`text-xs italic ${saiu ? 'opacity-80' : 'text-slate-500'}`}
        title={falhou ? mensagem.erro : undefined}
      >
        {aguardando ? `Carregando ${nome.toLowerCase()}…` : `${nome} indisponível`}
      </p>
    )
  }

  if (mensagem.tipo === 'imagem') {
    // Abre em outra aba no tamanho real: no balão ela é miniatura, e foto de
    // equipamento com defeito ou de comprovante precisa ser vista de perto.
    return (
      <a href={url} target="_blank" rel="noreferrer" className="block -mx-1 -mt-0.5 mb-1">
        <img
          src={url}
          alt={mensagem.texto || 'Foto recebida pelo WhatsApp'}
          loading="lazy"
          className="max-h-72 w-auto max-w-full rounded-xl object-cover"
        />
      </a>
    )
  }

  if (mensagem.tipo === 'audio') {
    // `preload="metadata"`: carrega só a duração. Uma conversa com vinte
    // áudios baixaria todos ao abrir se fosse "auto".
    return <audio controls preload="metadata" src={url} className="w-64 max-w-full" />
  }

  if (mensagem.tipo === 'video') {
    return (
      <video controls preload="metadata" src={url} className="max-h-72 w-auto max-w-full rounded-xl" />
    )
  }

  return (
    <a
      href={url}
      target="_blank"
      rel="noreferrer"
      className={`inline-flex items-center gap-1.5 text-sm font-semibold underline underline-offset-2 ${saiu ? '' : 'text-blue-600'}`}
    >
      <IconFileText size={14} />
      {mensagem.midiaNome || 'Abrir documento'}
    </a>
  )
}

// O texto da mensagem, com os endereços de site clicáveis.
function TextoComLinks({ texto, saiu }) {
  return partesComLinks(texto).map((parte, i) => (parte.url ? (
    <a
      key={i}
      href={parte.url}
      target="_blank"
      rel="noopener noreferrer"
      className={`underline underline-offset-2 ${saiu ? '' : 'text-blue-600'}`}
    >
      {parte.texto}
    </a>
  ) : parte.texto))
}

function Balao({ mensagem }) {
  const saiu = mensagem.direcao === 'saida'

  // Apagada para todos: o balão fica — saber que algo foi dito, e quando,
  // continua valendo para quem atende —, mas o conteúdo some, como no WhatsApp.
  if (mensagem.apagadaEm) {
    return (
      <div className={`flex ${saiu ? 'justify-end' : 'justify-start'}`}>
        <p className="rounded-2xl border border-slate-200 px-3.5 py-2 text-xs italic text-slate-500">
          Mensagem apagada · <span className="tnum">{horaDoInstante(mensagem.ocorridoEm)}</span>
        </p>
      </div>
    )
  }

  const temMidia = TIPOS_COM_MIDIA.includes(mensagem.tipo)
  return (
    <div className={`flex ${saiu ? 'justify-end' : 'justify-start'}`}>
      <div
        className={`max-w-[85%] sm:max-w-[75%] rounded-2xl px-3.5 py-2.5 ${
          saiu
            ? 'bg-blue-500 text-[var(--btn-primary-fg)] rounded-br-md'
            : 'bg-slate-100 text-slate-900 border border-slate-200 rounded-bl-md'
        }`}
      >
        {temMidia && <Midia mensagem={mensagem} saiu={saiu} />}
        {/* Na mídia o texto é a legenda, e vem depois dela — como no WhatsApp. */}
        {mensagem.texto && (
          <p className={`text-sm leading-relaxed whitespace-pre-wrap break-words ${temMidia ? 'mt-1' : ''}`}>
            <TextoComLinks texto={mensagem.texto} saiu={saiu} />
          </p>
        )}
        {/* Enquete, localização, contato: coisas que o sistema ainda não sabe
            desenhar. Melhor dizer isso do que mostrar um balão vazio, que parece
            defeito. */}
        {!temMidia && !mensagem.texto && (
          <p className={`text-xs italic ${saiu ? 'opacity-80' : 'text-slate-500'}`}>
            Tipo de mensagem que o sistema ainda não mostra — veja no celular.
          </p>
        )}
        <div className={`mt-1 flex items-center justify-end gap-1 text-[10px] ${saiu ? 'opacity-80' : 'text-slate-400'}`}>
          {mensagem.editadaEm && <span>editada ·</span>}
          {/* Saiu sozinha, na hora marcada: o reloginho diz que ninguém apertou
              Enviar naquele momento — útil quando o cliente responde "ué, você
              me mandou às 7h?". */}
          {mensagem.automacao === 'agendada' && (
            <span title="Mensagem agendada" aria-label="Mensagem agendada" className="inline-flex">
              <IconClock size={11} />
            </span>
          )}
          <span className="tnum">{horaDoInstante(mensagem.ocorridoEm)}</span>
          {saiu && <StatusEntrega status={mensagem.status} />}
        </div>
      </div>
    </div>
  )
}

// As agendadas desta conversa, acima do campo de texto: o que ainda vai sair
// (com Cancelar) e o que não saiu (com o motivo). A enviada some daqui porque já
// aparece no chat, com o reloginho.
function ListaDeAgendadas({ agendadas, onCancelar, cancelando }) {
  if (!agendadas.length) return null
  return (
    <ul className="space-y-1.5" aria-label="Mensagens agendadas">
      {agendadas.map((a) => {
        const erro = a.status === 'erro'
        return (
          <li
            key={a.id}
            className={`flex items-start gap-2 rounded-xl border px-3 py-2 text-xs ${
              erro ? 'border-red-200 bg-red-50' : 'border-slate-200 bg-slate-100'
            }`}
          >
            <span className={`mt-0.5 shrink-0 ${erro ? 'text-red-600' : 'text-slate-500'}`}>
              {erro ? <IconAlert size={14} /> : <IconClock size={14} />}
            </span>
            <div className="min-w-0 flex-1">
              <p className="truncate text-slate-800" title={a.texto}>{a.texto}</p>
              <p className={`mt-0.5 ${erro ? 'font-semibold text-red-600' : 'text-slate-500'}`}>
                {erro
                  ? `Não saiu: ${a.erro || 'motivo desconhecido'}`
                  : a.status === 'enviando'
                    ? 'Saindo agora…'
                    : <>Sai em <span className="tnum">{formatarBrasilia(a.enviarEm)}</span></>}
              </p>
            </div>
            {a.status === 'pendente' && (
              <button
                type="button"
                onClick={() => onCancelar(a)}
                disabled={cancelando === a.id}
                className="shrink-0 rounded-full px-2.5 py-1 font-semibold text-red-600 hover:bg-red-50 cursor-pointer disabled:opacity-40"
              >
                {cancelando === a.id ? 'Cancelando…' : 'Cancelar'}
              </button>
            )}
          </li>
        )
      })}
    </ul>
  )
}

// Os arquivos escolhidos que ainda não saíram, acima do campo de texto. Cada um
// some daqui quando sai; o que falhar fica, para tentar de novo.
function BandejaDeAnexos({ anexos, onRemover, travada }) {
  if (!anexos.length) return null
  return (
    <ul className="flex max-h-40 flex-wrap gap-2 overflow-y-auto" aria-label="Arquivos para enviar">
      {anexos.map((a) => (
        <li
          key={a.id}
          className="flex w-full items-center gap-2.5 rounded-xl border border-slate-200 bg-slate-100 p-1.5 sm:w-64"
        >
          {a.tipo === 'imagem' && (
            <img src={a.previa} alt="" className="h-11 w-11 shrink-0 rounded-lg object-cover" />
          )}
          {a.tipo === 'video' && (
            <video src={a.previa} muted playsInline preload="metadata" className="h-11 w-11 shrink-0 rounded-lg object-cover" />
          )}
          {!a.previa && (
            <span className="inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-lg bg-slate-200 text-slate-600">
              <IconFileText size={18} />
            </span>
          )}
          <div className="min-w-0 flex-1 text-xs">
            <p className="truncate font-semibold text-slate-800" title={a.nome}>{a.nome}</p>
            <p className="truncate text-slate-500">
              {a.tipo === 'audio' ? 'Vai como nota de voz' : NOME_DA_MIDIA[a.tipo]}
              {' · '}<span className="tnum">{tamanhoLegivel(a.arquivo.size)}</span>
            </p>
          </div>
          <button
            type="button"
            onClick={() => onRemover(a)}
            disabled={travada}
            aria-label={`Tirar ${a.nome}`}
            title="Tirar"
            className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-lg text-slate-500 hover:bg-slate-200 cursor-pointer disabled:opacity-40"
          >
            <IconX size={16} />
          </button>
        </li>
      ))}
    </ul>
  )
}

// Painel de conversa: o histórico e o campo de envio.
//
// Ele não sabe de onde vieram as mensagens — recebe a lista pronta e devolve o
// texto digitado em `onEnviar(texto, anexo)`, que responde se saiu. É por isso que a mesma peça serve para a prévia
// com dados fictícios de hoje e, depois, para a conversa real vinda do banco.
export default function ConversaWhatsApp({ conversa, onEnviar, aviso }) {
  const [texto, setTexto] = useState('')
  const fimRef = useRef(null)
  const campoRef = useRef(null)

  const mensagens = conversa?.mensagens ?? []

  // ---- Agendar ----
  // Só conversa que já existe no banco pode ter agendada: a do rascunho (aberta
  // pela ficha, sem nenhuma mensagem ainda) não tem id para ligar a linha.
  const conversaId = conversa && !conversa.rascunho ? conversa.id : ''
  const [agendando, setAgendando] = useState(false)
  const [quando, setQuando] = useState('')
  const [agendadas, setAgendadas] = useState([])
  const [erroAgenda, setErroAgenda] = useState('')
  const [salvando, setSalvando] = useState(false)
  const [cancelando, setCancelando] = useState('')

  useEffect(() => {
    setAgendadas([])
    setAgendando(false)
    setErroAgenda('')
    if (!conversaId) return undefined
    let vivo = true
    const recarregar = () =>
      carregarAgendadas(conversaId)
        .then((lista) => { if (vivo) setAgendadas(lista) })
        .catch(() => { /* a lista é auxiliar: sem ela, a conversa continua usável */ })
    recarregar()
    // O relógio envia sem ninguém na tela: o Realtime avisa, e a linha sai da
    // lista (ou vira erro) sozinha. A mensagem mesmo chega pelo Realtime das
    // mensagens, que a tela já escuta.
    const desligar = assinarAgendadas(conversaId, recarregar)
    return () => { vivo = false; desligar() }
  }, [conversaId])

  function alternarAgendar() {
    setErroAgenda('')
    if (agendando) {
      setAgendando(false)
      return
    }
    setQuando(proximaHoraCheia())
    setAgendando(true)
    campoRef.current?.focus()
  }

  async function agendar() {
    // A mesma conferência do servidor, aqui só para avisar antes da viagem. Quem
    // decide de verdade é a wa-agendar.
    const pedido = validarAgendamento({ texto, quando })
    if (pedido.erro) {
      setErroAgenda(pedido.erro)
      return
    }
    setSalvando(true)
    setErroAgenda('')
    try {
      const nova = await agendarMensagem({ conversaId, texto: pedido.texto, quando })
      setAgendadas((lista) =>
        [...lista.filter((a) => a.id !== nova.id), nova].sort((a, b) => (a.enviarEm < b.enviarEm ? -1 : 1)))
      setTexto('')
      setAgendando(false)
    } catch (falha) {
      setErroAgenda(falha.message)
    } finally {
      setSalvando(false)
    }
  }

  async function cancelar(agendada) {
    setCancelando(agendada.id)
    setErroAgenda('')
    try {
      await cancelarAgendada(agendada.id)
      setAgendadas((lista) => lista.filter((a) => a.id !== agendada.id))
    } catch (falha) {
      setErroAgenda(falha.message)
      carregarAgendadas(conversaId).then(setAgendadas).catch(() => {})
    } finally {
      setCancelando('')
    }
  }

  // Rola para a última mensagem ao abrir a conversa e a cada mensagem nova —
  // conversa que abre no começo obriga a rolar até embaixo toda vez.
  useEffect(() => {
    fimRef.current?.scrollIntoView({ block: 'end' })
  }, [conversa?.id, mensagens.length])

  // ---- Anexos ----
  const arquivoRef = useRef(null)
  const [anexos, setAnexos] = useState([])
  const [preparando, setPreparando] = useState(false)
  const [enviandoAnexos, setEnviandoAnexos] = useState(false)
  // O estado só vale na próxima renderização; dois cliques colados passariam os
  // dois, e o cliente receberia o arquivo em dobro. A ref trava na hora.
  const enviandoRef = useRef(false)
  const [erroAnexo, setErroAnexo] = useState('')

  // Trocar de conversa esvazia a bandeja. Sem isto, o arquivo escolhido para um
  // cliente iria para o próximo que fosse aberto.
  const idAtual = conversa?.id ?? null
  const idRef = useRef(idAtual)
  idRef.current = idAtual
  const anexosRef = useRef(anexos)
  anexosRef.current = anexos
  useEffect(() => () => {
    anexosRef.current.forEach((a) => a.previa && URL.revokeObjectURL(a.previa))
    setAnexos([])
    setErroAnexo('')
  }, [idAtual])

  function escolherArquivo(aceita, e) {
    e.currentTarget.closest('details')?.removeAttribute('open')
    arquivoRef.current.accept = aceita
    arquivoRef.current.click()
  }

  async function adicionar(arquivos) {
    if (!arquivos.length || enviandoAnexos) return
    if (agendando) {
      setErroAnexo('Só texto pode ser agendado. Feche o agendamento para enviar arquivos.')
      return
    }
    const cabem = arquivos.slice(0, LIMITE_ANEXOS - anexos.length)
    const avisos = cabem.length < arquivos.length ? [`São no máximo ${LIMITE_ANEXOS} arquivos por vez.`] : []
    const daConversa = idAtual
    setErroAnexo('')
    setPreparando(true)
    for (const arquivo of cabem) {
      try {
        const pronto = await prepararAnexo(arquivo)
        // Encolher a foto leva um instante: se a conversa mudou nesse meio, para.
        if (idRef.current !== daConversa) {
          if (pronto.previa) URL.revokeObjectURL(pronto.previa)
          break
        }
        setAnexos((lista) => [...lista, pronto])
      } catch (falha) {
        avisos.push(falha.message)
      }
    }
    setPreparando(false)
    if (idRef.current !== daConversa) return
    setErroAnexo(avisos.join(' '))
    campoRef.current?.focus()
  }

  function tirar(anexo) {
    if (anexo.previa) URL.revokeObjectURL(anexo.previa)
    setAnexos((lista) => lista.filter((a) => a.id !== anexo.id))
  }

  // Um arquivo por mensagem, em ordem, com o texto de legenda no primeiro que
  // aceita. Para no primeiro que falhar: o que sobrou continua na bandeja.
  async function enviarAnexos() {
    if (enviandoRef.current) return
    enviandoRef.current = true
    const limpo = texto.trim()
    const comLegenda = anexoDaLegenda(anexos, limpo)
    setEnviandoAnexos(true)
    setErroAnexo('')
    try {
      for (const [i, anexo] of anexos.entries()) {
        const saiu = await onEnviar(i === comLegenda ? limpo : '', anexo)
        if (!saiu) return
        tirar(anexo)
        if (i === comLegenda) setTexto('')
      }
      if (limpo && comLegenda === -1 && await onEnviar(limpo)) setTexto('')
    } finally {
      enviandoRef.current = false
      setEnviandoAnexos(false)
    }
  }

  // Ctrl+V de um print ou de um arquivo copiado.
  function aoColar(e) {
    const arquivos = [...e.clipboardData.files]
    if (!arquivos.length) return
    e.preventDefault()
    adicionar(arquivos)
  }

  function usarModelo(modelo, e) {
    e.currentTarget.closest('details')?.removeAttribute('open')
    setTexto(
      aplicarModelo(modelo.texto, {
        cliente: (conversa?.clienteNome || conversa?.nomeWhatsapp || '').split(' ')[0],
        usuario: usuarioAtual(),
      }),
    )
    campoRef.current?.focus()
  }

  function enviar(e) {
    e.preventDefault()
    // Com a linha de data aberta, Enter e o botão AGENDAM em vez de enviar.
    if (agendando) {
      if (!salvando) agendar()
      return
    }
    if (preparando || enviandoAnexos) return
    if (anexos.length) {
      enviarAnexos()
      return
    }
    const limpo = texto.trim()
    if (!limpo) return
    onEnviar(limpo)
    setTexto('')
  }

  // Enter envia, Shift+Enter quebra linha — o hábito de qualquer mensageiro.
  function aoTeclar(e) {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault()
      enviar(e)
    }
  }

  let ultimoDia = ''

  return (
    <div className="flex flex-col h-full min-h-0">
      <div className="flex-1 min-h-0 overflow-y-auto px-3 sm:px-4 py-4 space-y-2">
        {mensagens.length === 0 && (
          <p className="text-sm text-slate-500 text-center py-10">
            {/* Conversa que ainda não existe no banco (veio da ficha do cliente)
                não é o mesmo que conversa vazia — e dizer "nenhuma mensagem"
                para as duas faria parecer que algo se perdeu. */}
            {conversa?.rascunho
              ? 'Vocês ainda não conversaram por aqui. Escreva a primeira mensagem.'
              : 'Nenhuma mensagem nesta conversa.'}
          </p>
        )}
        {mensagens.map((mensagem) => {
          const dia = diaDoInstante(mensagem.ocorridoEm)
          const novoDia = dia !== ultimoDia
          ultimoDia = dia
          return (
            <div key={mensagem.id} className="space-y-2">
              {novoDia && <SeparadorDeDia dia={dia} />}
              <Balao mensagem={mensagem} />
            </div>
          )
        })}
        <div ref={fimRef} />
      </div>

      <form onSubmit={enviar} className="shrink-0 border-t border-slate-200 p-3 space-y-2">
        {aviso}

        <ListaDeAgendadas agendadas={agendadas} onCancelar={cancelar} cancelando={cancelando} />

        {agendando && (
          <div className="flex flex-wrap items-center gap-2 rounded-xl border border-blue-200 bg-blue-50 px-3 py-2">
            <IconClock size={16} className="text-blue-600" />
            <label htmlFor="agendar-quando" className="text-xs font-semibold text-slate-700">
              Enviar em
            </label>
            <input
              id="agendar-quando"
              type="datetime-local"
              value={quando}
              min={paraCampoBrasilia(Date.now() + 60 * 1000)}
              onChange={(e) => { setQuando(e.target.value); setErroAgenda('') }}
              className={`${inputCls} !w-auto !py-1.5 text-sm tnum`}
            />
            <span className="text-[11px] text-slate-500">horário de Brasília</span>
            <button
              type="button"
              onClick={alternarAgendar}
              aria-label="Fechar agendamento"
              title="Voltar a enviar na hora"
              className="ml-auto inline-flex h-8 w-8 items-center justify-center rounded-lg text-slate-500 hover:bg-slate-200 cursor-pointer"
            >
              <IconX size={16} />
            </button>
          </div>
        )}

        {erroAgenda && (
          <p role="alert" className="text-xs font-semibold text-red-600">{erroAgenda}</p>
        )}

        <BandejaDeAnexos anexos={anexos} onRemover={tirar} travada={enviandoAnexos} />
        {preparando && <p className="text-[11px] font-semibold text-slate-500">Preparando o arquivo…</p>}
        {erroAnexo && (
          <p role="alert" className="text-xs font-semibold text-red-600">{erroAnexo}</p>
        )}

        <input
          ref={arquivoRef}
          type="file"
          multiple
          hidden
          aria-label="Arquivos para enviar"
          onChange={(e) => {
            const arquivos = [...e.target.files]
            // Limpa para o mesmo arquivo poder ser escolhido de novo.
            e.target.value = ''
            adicionar(arquivos)
          }}
        />

        {/* No celular o campo ocupa a linha de cima inteira: com quatro botões ao
            lado, sobrariam poucas letras de largura para escrever. */}
        <div className="flex flex-wrap items-end gap-2 sm:flex-nowrap">
          <details className="relative shrink-0">
            <summary
              aria-label="Anexar arquivo"
              title="Anexar foto, vídeo ou documento"
              className="list-none inline-flex h-11 w-11 cursor-pointer items-center justify-center rounded-xl border border-slate-300 bg-slate-100 text-slate-700 hover:bg-slate-200 [&::-webkit-details-marker]:hidden"
            >
              <IconClipe size={18} />
            </summary>
            <div className="absolute bottom-full left-0 z-20 mb-2 w-60 rounded-2xl superficie-flutuante p-1.5">
              {[
                ['Foto ou vídeo', 'image/*,video/*'],
                ['Documento ou áudio', ''],
              ].map(([rotulo, aceita]) => (
                <button
                  key={rotulo}
                  type="button"
                  onClick={(e) => escolherArquivo(aceita, e)}
                  className="flex min-h-11 w-full items-center rounded-lg px-3 text-left text-sm font-semibold text-slate-800 hover:bg-slate-200 cursor-pointer"
                >
                  {rotulo}
                </button>
              ))}
            </div>
          </details>

          <details className="relative shrink-0">
            <summary
              aria-label="Modelos de mensagem"
              title="Modelos de mensagem"
              className="list-none inline-flex h-11 w-11 cursor-pointer items-center justify-center rounded-xl border border-slate-300 bg-slate-100 text-slate-700 hover:bg-slate-200 [&::-webkit-details-marker]:hidden"
            >
              <IconFileText size={18} />
            </summary>
            <div className="absolute bottom-full left-0 z-20 mb-2 w-[19rem] rounded-2xl superficie-flutuante p-1.5">
              <p className="px-3 pt-1 pb-2 text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                Modelos
              </p>
              {MODELOS_MENSAGEM.map((modelo) => (
                <button
                  key={modelo.id}
                  type="button"
                  onClick={(e) => usarModelo(modelo, e)}
                  className="block w-full rounded-lg px-3 py-2 text-left hover:bg-slate-200"
                >
                  <span className="block text-sm font-semibold text-slate-800">{modelo.rotulo}</span>
                  <span className="block text-xs text-slate-500 line-clamp-2">{modelo.texto}</span>
                </button>
              ))}
              <p className="px-3 pt-2 pb-1 text-[11px] text-slate-500">
                O texto entra no campo preenchido. Você edita antes de enviar.
              </p>
            </div>
          </details>

          <textarea
            ref={campoRef}
            className={`${inputCls} order-first basis-full resize-none sm:order-none sm:basis-auto`}
            rows={2}
            value={texto}
            onChange={(e) => setTexto(e.target.value)}
            onKeyDown={aoTeclar}
            onPaste={aoColar}
            readOnly={enviandoAnexos}
            placeholder={anexos.length ? 'Escreva uma legenda (opcional)…' : 'Escreva uma mensagem…'}
          />

          {conversaId && (
            <button
              type="button"
              onClick={alternarAgendar}
              aria-label="Agendar"
              aria-pressed={agendando}
              disabled={anexos.length > 0}
              title={anexos.length ? 'Só texto pode ser agendado' : agendando ? 'Voltar a enviar na hora' : 'Agendar para mais tarde'}
              className={`inline-flex h-11 w-11 shrink-0 cursor-pointer items-center justify-center rounded-xl border disabled:opacity-40 disabled:cursor-not-allowed ${
                agendando
                  ? 'border-blue-500 bg-blue-500 text-[var(--btn-primary-fg)]'
                  : 'border-slate-300 bg-slate-100 text-slate-700 hover:bg-slate-200'
              }`}
            >
              <IconClock size={18} />
            </button>
          )}

          <Button
            type="submit"
            disabled={(!texto.trim() && !anexos.length) || salvando || preparando || enviandoAnexos}
            className="ml-auto shrink-0 sm:ml-0"
          >
            {agendando ? (salvando ? 'Agendando…' : 'Agendar') : enviandoAnexos ? 'Enviando…' : 'Enviar'}
          </Button>
        </div>
      </form>
    </div>
  )
}

// Cabeçalho da conversa — quem é, o número e o vínculo com o cadastro. Número
// sem cliente é o caso que precisa de ação, então ele aparece como convite para
// vincular, e não como um erro.
export function CabecalhoConversa({
  conversa, onVoltar, acoes, onVincular, onCadastrar, onArquivar,
}) {
  const identificado = !!conversa.clienteNome
  const podeCadastrar = !conversa.clienteId && !!onCadastrar
  const podeVincular = !conversa.clienteId && !!onVincular
  const temMenu = podeCadastrar || podeVincular || !!onArquivar || !!conversa.clienteId

  function fecharMenu(e) {
    e.currentTarget.closest('details')?.removeAttribute('open')
  }

  // Mesma aparência do menu do cartão do funil — é o mesmo gesto, os três
  // pontos, e ele não deve mudar de cara conforme a tela.
  const itemMenu =
    'flex min-h-11 w-full items-center gap-2 rounded-lg px-3 text-left text-sm font-semibold text-slate-700 hover:bg-slate-200 cursor-pointer'

  return (
    <header className="shrink-0 flex items-center gap-3 border-b border-slate-200 px-3 sm:px-4 py-3">
      {onVoltar && (
        <button
          type="button"
          onClick={onVoltar}
          className="lg:hidden -ml-1 inline-flex h-10 w-10 items-center justify-center rounded-lg text-slate-500 hover:bg-slate-100 cursor-pointer"
          aria-label="Voltar para as conversas"
        >
          ←
        </button>
      )}
      <AvatarConversa conversa={conversa} />
      <div className="min-w-0 flex-1">
        <p className="text-sm font-semibold text-slate-900 truncate">
          {conversa.clienteNome || conversa.nomeWhatsapp || conversa.numero}
        </p>
        <p className="text-xs text-slate-500 truncate">
          {conversa.numero}
          {conversa.negociacao ? ` · ${conversa.negociacao}` : ''}
        </p>
      </div>
      {/* A etapa do CRM entra aqui: quem está lendo a conversa é quem sabe se o
          negócio andou. Ver EtapaOportunidade. */}
      {acoes}
      {!identificado && onVincular && (
        <button
          type="button"
          onClick={onVincular}
          className="shrink-0 rounded-full border border-slate-300 bg-transparent px-2.5 py-1.5 text-[11px] font-medium text-amber-600 cursor-pointer hover:bg-slate-100"
          title="Este número não está no cadastro"
        >
          Vincular a um cliente
        </button>
      )}
      {/* Os três pontos. Até aqui eram um <span> sem clique — um botão que
          parecia botão e não era, que é pior do que não existir.
          Agora carregam o que se faz COM a conversa, e não dentro dela:
          transformar o contato em cliente e tirar o fio da caixa de entrada.

          E somem quando não há nada a fazer — é o caso da conversa aberta pela
          ficha do cliente, que ainda não existe no banco: não dá para arquivar
          nem cadastrar o que já é cliente. Menu vazio é a mesma armadilha do
          <span> de antes. */}
      {temMenu && (
      <details className="relative shrink-0">
        <summary
          aria-label="Ações da conversa"
          className="list-none inline-flex h-9 w-9 cursor-pointer items-center justify-center rounded-lg text-slate-500 hover:bg-slate-100 [&::-webkit-details-marker]:hidden"
        >
          <IconMais size={18} />
        </summary>

        <div className="absolute right-0 top-10 z-20 w-60 rounded-2xl superficie-flutuante p-1">
          {/* O caminho de volta para a ficha. Atender pelo WhatsApp é metade da
              informação: o que ele comprou, quando foi a última visita e quando
              vence o refil estão na ficha, e ter que procurar o cliente pelo
              nome no meio do atendimento é o tipo de atrito que faz ninguém
              olhar. */}
          {conversa.clienteId && (
            <Link
              to={`/clientes/${conversa.clienteId}`}
              draggable={false}
              className={itemMenu}
              onClick={fecharMenu}
            >
              Abrir ficha do cliente
            </Link>
          )}

          {/* Cadastrar e vincular só aparecem para quem não é cliente. Para
              quem já é, seriam duas linhas mortas — e menu com opção inútil
              ensina a não ler o menu. */}
          {!conversa.clienteId && onCadastrar && (
            <button type="button" className={itemMenu} onClick={(e) => { fecharMenu(e); onCadastrar() }}>
              Cadastrar como cliente
            </button>
          )}
          {!conversa.clienteId && onVincular && (
            <button type="button" className={itemMenu} onClick={(e) => { fecharMenu(e); onVincular() }}>
              Vincular a um cliente existente
            </button>
          )}

          {onArquivar && (
            <button
              type="button"
              // A linha separadora só quando há algo acima para separar.
              className={`${itemMenu} ${podeCadastrar || podeVincular || conversa.clienteId ? 'border-t border-slate-200 mt-1 pt-1' : ''}`}
              onClick={(e) => { fecharMenu(e); onArquivar() }}
            >
              {conversa.arquivada ? 'Tirar do arquivo' : 'Arquivar conversa'}
            </button>
          )}
        </div>
      </details>
      )}
    </header>
  )
}
