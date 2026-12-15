import { useEffect, useState } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { Page, Badge, Empty, Button, Modal, notificar, CampoBusca } from '../components/ui.jsx'
import { IconMessage, IconAlert } from '../components/icons.jsx'
import { rotuloRelativo, diaCurto, diaDoInstante, horaDoInstante } from '../lib/datas.js'
import {
  clientes, conversasRecentes, carregarMensagens, mensagensDaConversa,
  marcarConversaLida, enviarMensagemWhatsapp, assinarWhatsapp,
  vincularConversaACliente, atualizarAvatares,
  arquivarConversa, cadastrarClienteDaConversa, conversaDoCliente, conversaDoNumero,
  garantirOportunidadeDoCliente, clienteInativo, textoInativacao,
  numerosWhatsapp, numeroEmUso, usarNumero, desconectarWhatsapp, reiniciarWhatsapp,
  etiquetasDaConversa, funisOrdenados, assinarCrm, oportunidadeDaConversa,
} from '../data/repository.js'
import { formatarE164, paraE164, telefonesDoCliente } from '../lib/telefone.js'
import { indexarBusca, prepararBusca, filtrarPorBusca } from '../lib/texto.js'
import EtiquetaFunil, { BolinhaFunil } from '../components/EtiquetaFunil.jsx'
import ClienteFormFields from '../components/ClienteFormFields.jsx'
import ConversaWhatsApp, { CabecalhoConversa, AvatarConversa } from '../components/ConversaWhatsApp.jsx'
import EtapaOportunidade from '../components/EtapaOportunidade.jsx'
import NotasDaConversa from '../components/NotasDaConversa.jsx'
import ClienteBusca from '../components/ClienteBusca.jsx'
import { useConexaoWhatsapp, problemaDaConexao, ModalConectar, ModalNumeros } from '../components/ConexaoWhatsapp.jsx'

// A caixa de entrada do WhatsApp.
//
// As mensagens chegam pela Edge Function `wa-webhook` (a Evolution Go avisa o
// servidor, não o navegador), e a tela descobre pelo Realtime — ver
// `assinarWhatsapp` no repositório. É a única tela do sistema em que o conteúdo
// muda sem ninguém ter clicado em nada.

// Mesmos campos do cadastro da tela de Clientes — é o mesmo cliente, e um
// cadastro pela metade aqui viraria trabalho de conferência depois.
const FORM_CLIENTE_VAZIO = {
  nome: '', telefone: '', email: '', cpfCnpj: '',
  endereco: '', numeroComplemento: '', bairro: '', cidade: '', uf: '', cep: '',
  observacoes: '',
}

// Os botões do rodapé, ao lado do estado do número: pequenos como a etiqueta,
// para não roubar altura do painel de conversas.
const acaoDoNumero =
  'shrink-0 rounded-lg px-2 py-1 text-[11px] font-semibold text-slate-500 hover:bg-slate-100 hover:text-slate-700 cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed'

// Rótulo de quando foi a última mensagem: hora se foi hoje, "Ontem", ou a data.
function quando(iso) {
  if (!iso) return ''
  const dia = diaDoInstante(iso)
  const relativo = rotuloRelativo(dia)
  if (relativo === 'Hoje') return horaDoInstante(iso)
  return relativo || diaCurto(dia)
}

// O filtro por funil fica lembrado no NAVEGADOR (localStorage), e não só na
// aba: quem atende o pós-venda abre a caixa de entrada já em "Pós-venda" todo
// dia. Valores: 'todos', 'sem' (contatos sem nenhum negócio) ou o id do funil.
const CHAVE_FILTRO_FUNIL = 'waterfall:whatsapp:funil'

function lerFiltroFunil() {
  try { return localStorage.getItem(CHAVE_FILTRO_FUNIL) || 'todos' } catch { return 'todos' }
}

function gravarFiltroFunil(valor) {
  try { localStorage.setItem(CHAVE_FILTRO_FUNIL, valor) } catch { /* modo privado: só não lembra */ }
}

export default function WhatsApp() {
  const [, forcarRender] = useState(0)
  const recarregar = () => forcarRender((n) => n + 1)
  const [parametros, definirParametros] = useSearchParams()

  const [abertaId, setAbertaId] = useState(null)
  const [carregando, setCarregando] = useState(false)
  const [enviando, setEnviando] = useState(false)

  // O NÚMERO em uso (migração 034: um por usuário). A tela inteira olha para
  // ele: a lista, a conversa nova, o aviso de conexão, desconectar e reiniciar.
  // A gestão troca de número; os outros só têm o próprio.
  const [numero, setNumero] = useState(numeroEmUso())
  const [numeros, setNumeros] = useState(null)
  const [escolhendo, setEscolhendo] = useState(false)
  const [mexendo, setMexendo] = useState('')
  const [confirmarDesconectar, setConfirmarDesconectar] = useState(false)
  const numeroAtual = numeros?.numeros?.find((n) => n.instancia === numero) ?? null
  // Olhando o número da empresa ou de outra pessoa — conectar, reconectar ou
  // desconectar ali vale para todos que o usam.
  const numeroAlheio = !!numeroAtual && !numeroAtual.meu
  const semNumeroProprio = !!numeros && !numeros.meu

  // O estado da conexão: ao abrir a tela e a cada 5 minutos (ver
  // useConexaoWhatsapp). Cada verificação também regrava o webhook.
  const [conexao, verificarConexao] = useConexaoWhatsapp(numero)
  const problema = problemaDaConexao(conexao)
  // false | { novo, instancia } — o que a janela do QR vai conectar.
  const [conectando, setConectando] = useState(false)
  const [vincular, setVincular] = useState(null)
  const [cadastro, setCadastro] = useState(null)

  // Conversa que ainda NÃO existe no banco.
  //
  // É o caminho vindo da ficha do cliente ("Chamar no WhatsApp") de alguém que
  // nunca escreveu. A alternativa seria criar a linha em `conversas` na hora de
  // abrir — e aí todo cliente que você abriu e desistiu de escrever viraria uma
  // conversa vazia entulhando a caixa de entrada, para sempre.
  //
  // Nada é gravado enquanto ninguém escrever. Quando a primeira mensagem sai, a
  // própria `wa-enviar` cria a conversa (ela já sabia fazer isso a partir de um
  // número solto) e a tela troca o rascunho pela conversa de verdade.
  const [rascunho, setRascunho] = useState(null)

  // Arquivar sem poder desarquivar seria uma porta de mão única: a conversa
  // sumiria da lista e o "Tirar do arquivo" do menu nunca seria alcançável.
  // Por isso o interruptor no cabeçalho da lista.
  const [verArquivadas, setVerArquivadas] = useState(false)
  const todas = conversasRecentes({ incluirArquivadas: verArquivadas, instancia: numero })
    .filter((c) => (verArquivadas ? c.arquivada : true))
  // A conversa aberta é procurada em TODAS, e não na lista filtrada: mudar o
  // filtro ou a busca não pode fechar a conversa que você está respondendo.
  const aberta = abertaId ? todas.find((c) => c.id === abertaId) ?? null : null

  // A busca da caixa de entrada: nome, telefone (pelos dígitos) e a última
  // mensagem. A mesma regra das outras listas do sistema.
  const [busca, setBusca] = useState('')
  const consulta = prepararBusca(busca)
  const achadas = filtrarPorBusca(todas, consulta, (c) => {
    const cliente = clientes.get(c.clienteId)
    return indexarBusca({
      principal: cliente?.nome || c.nomeWhatsapp,
      outros: [c.nomeWhatsapp, c.ultimaPrevia],
      numeros: [c.numero, ...(cliente ? telefonesDoCliente(cliente).map((t) => t.numero) : [])],
    })
  })

  // As etiquetas de cada conversa, calculadas uma vez por render: servem à
  // lista, à contagem dos botões do filtro e ao próprio filtro.
  const etiquetas = new Map(achadas.map((c) => [c.id, etiquetasDaConversa(c)]))
  const funisDoFiltro = funisOrdenados()
  const [filtroGuardado, setFiltroGuardado] = useState(lerFiltroFunil)
  // Funil que foi removido não pode deixar a lista presa num filtro vazio.
  const filtroFunil = filtroGuardado === 'todos' || filtroGuardado === 'sem' ||
    funisDoFiltro.some((f) => f.id === filtroGuardado) ? filtroGuardado : 'todos'
  function escolherFiltroFunil(valor) {
    setFiltroGuardado(valor)
    gravarFiltroFunil(valor)
  }
  const doFiltro = (valor) => (c) => {
    const daConversa = etiquetas.get(c.id) ?? []
    if (valor === 'todos') return true
    if (valor === 'sem') return daConversa.length === 0
    return daConversa.some((e) => e.funilId === valor)
  }
  // Cada botão conta o que mostraria JUNTO com os outros filtros (ativas ou
  // arquivadas, e a busca) — "Minhas + Pós-venda", na forma desta tela.
  const contagem = (valor) => achadas.filter(doFiltro(valor)).length
  const lista = achadas.filter(doFiltro(filtroFunil))
  const filtrando = !consulta.vazia || filtroFunil !== 'todos'
  // Conta sempre as ATIVAS, e não a lista que está na tela: o contador precisa
  // querer dizer a mesma coisa em qualquer aba, senão ele deixa de ser um
  // número em que se confia.
  const totalNaoLidas = conversasRecentes({ instancia: numero }).reduce((soma, c) => soma + Number(c.naoLidas || 0), 0)

  useEffect(() => assinarWhatsapp(recarregar), [])
  // As etiquetas "Funil · Etapa" mudam quando alguém move o cartão no CRM — em
  // outra aba ou em outro computador. Sem isto, só no F5.
  useEffect(() => assinarCrm(recarregar), [])

  // Quais números esta pessoa pode usar, e qual fica em uso.
  //
  // AO ABRIR A TELA, SEMPRE O PRÓPRIO NÚMERO. Antes valia o escolhido da última
  // vez, e quem da gestão tinha olhado o número da empresa voltava nele. Aí o
  // botão "Conectar o número" pareava o celular da pessoa NA INSTÂNCIA DA
  // EMPRESA, e o número mudava para todo mundo. Trocar para o da empresa (ou o
  // de outra pessoa) continua possível, mas só dura até a próxima abertura.
  //
  // `inicio`: true só na primeira carga. Depois (ao fechar o QR, reiniciar…)
  // o número que a pessoa escolheu nesta visita continua valendo.
  async function carregarNumeros(inicio = false) {
    try {
      const dados = await numerosWhatsapp()
      setNumeros(dados)
      const lista = dados?.numeros ?? []
      const valido = lista.some((n) => n.instancia === numeroEmUso())
      const escolhido = inicio && dados?.meu
        ? dados.meu
        : valido
          ? numeroEmUso()
          : (dados?.meu ?? lista.find((n) => n.empresa)?.instancia ?? lista[0]?.instancia ?? '')
      if (escolhido !== numeroEmUso()) usarNumero(escolhido)
      setNumero(escolhido)
    } catch (falha) {
      notificar(falha?.message || String(falha), 'erro')
    }
  }
  useEffect(() => { carregarNumeros(true) }, [])

  function escolherNumero(instancia) {
    usarNumero(instancia)
    setNumero(instancia)
    setEscolhendo(false)
    // A conversa aberta é de outro número: mantê-la aberta faria a resposta
    // parecer que sai pelo número novo.
    setAbertaId(null)
    setRascunho(null)
  }

  async function reiniciar() {
    setMexendo('reiniciar')
    try {
      const estado = await reiniciarWhatsapp(numero)
      notificar(estado?.conectado ? 'Conexão reiniciada.' : 'Reiniciado, mas o número continua desconectado.')
    } catch (falha) {
      notificar(falha?.message || String(falha), 'erro')
    } finally {
      setMexendo('')
      verificarConexao()
      carregarNumeros()
    }
  }

  async function desconectar() {
    setConfirmarDesconectar(false)
    setMexendo('desconectar')
    try {
      await desconectarWhatsapp(numero)
      notificar('Número desconectado. Para voltar, conecte de novo pelo QR.')
    } catch (falha) {
      notificar(falha?.message || String(falha), 'erro')
    } finally {
      setMexendo('')
      verificarConexao()
      carregarNumeros()
    }
  }

  // Chegada pela ficha do cliente: /whatsapp?cliente=<id>.
  //
  // A conversa é procurada de duas formas, e a segunda importa: pelo vínculo
  // (`cliente_id`) e, se não houver, pelo TELEFONE. O segundo caso é comum —
  // a pessoa escreveu antes de existir cadastro, então a conversa está solta.
  // Achando assim, aproveitamos para amarrar as duas coisas: é a mesma pessoa,
  // e deixá-la como "sem cadastro" depois de vir da ficha dela seria absurdo.
  //
  // Espera o número em uso estar resolvido: a conversa procurada é a que o
  // cliente tem com ESTE número — a que ele tem com outro vendedor não aparece
  // nesta lista, e responder por aqui sairia pelo número errado.
  useEffect(() => {
    const alvo = parametros.get('cliente')
    if (!alvo || !numero) return

    const cliente = clientes.get(alvo)
    // A URL some assim que é lida: ela é uma ordem de navegação, não um estado
    // da tela. Mantê-la faria um F5 reabrir a conversa que você já fechou.
    definirParametros({}, { replace: true })
    if (!cliente) return

    // Sem `conversaDoNumero` aqui: `conversaDoCliente` já varre todos os
    // telefones do cadastro, e não só o principal.
    const existente = conversaDoCliente(alvo, { instancia: numero })
    if (existente) {
      setRascunho(null)
      setAbertaId(existente.id)
      if (!existente.clienteId) vincularConversaACliente(existente.id, alvo).then(recarregar)
      return
    }

    setAbertaId(null)
    setRascunho({
      clienteId: alvo,
      clienteNome: cliente.nome,
      numero: paraE164(cliente.telefone) || cliente.telefone || '',
    })
  }, [parametros, numero])


  // As fotos de perfil dos contatos, também uma vez ao abrir.
  //
  // Aqui e não na carga do sistema por dois motivos: é a tela onde as fotos
  // aparecem, e a busca é lenta de propósito — uma conversa por vez, para não
  // afogar a instância (ver _compartilhado/avatar.ts). Ninguém espera por ela:
  // a lista já desenhou com as iniciais, e as fotos entram quando chegam.
  //
  // Cada chamada cuida de um lote; as conversas restantes ficam para a próxima
  // vez que você abrir a tela. A fila anda sozinha ao longo dos dias.
  useEffect(() => {
    let ativo = true
    atualizarAvatares().then((quantas) => { if (ativo && quantas) recarregar() })
    return () => { ativo = false }
  }, [])

  // Abrir uma conversa é lê-la: busca o histórico e zera o contador.
  useEffect(() => {
    if (!abertaId) return
    let ativo = true
    setCarregando(true)
    ;(async () => {
      try {
        await carregarMensagens(abertaId)
        await marcarConversaLida(abertaId)
      } catch (falha) {
        notificar(falha?.message || String(falha), 'erro')
      } finally {
        if (ativo) { setCarregando(false); recarregar() }
      }
    })()
    return () => { ativo = false }
  }, [abertaId])

  // Devolve se saiu: quem chamou só limpa o anexo da tela quando deu certo.
  async function enviar(texto, anexo) {
    setEnviando(true)
    try {
      // No rascunho não há `conversaId` para mandar — é a `wa-enviar` que abre a
      // conversa, e ela devolve o id. É aí, e só aí, que o rascunho vira
      // conversa de verdade na tela.
      const resposta = await enviarMensagemWhatsapp(
        aberta
          ? { conversaId: aberta.id, texto, anexo }
          : { clienteId: rascunho.clienteId, numero: rascunho.numero, texto, anexo, instancia: numero },
      )
      if (!aberta && resposta?.conversaId) {
        // A conversa que VOCÊ começou pela ficha do cliente entra no funil.
        //
        // O webhook não faz isso: ele abre cartão para quem não é cliente (o
        // lead) e deixa cliente de fora de propósito — abrir negociação a cada
        // "bom dia" de quem já está na base transformaria o funil na caixa de
        // entrada com outro nome.
        //
        // Aqui a diferença é a intenção. Você saiu da ficha e foi atrás da
        // pessoa; isso é começo de negociação. Se já houver uma em andamento,
        // `garantirOportunidadeDoCliente` reaproveita em vez de criar outra.
        await garantirOportunidadeDoCliente(rascunho.clienteId, resposta.conversaId)
        setRascunho(null)
        setAbertaId(resposta.conversaId)
      }
      recarregar()
      return true
    } catch (falha) {
      notificar(falha?.message || String(falha), 'erro')
      return false
    } finally {
      setEnviando(false)
    }
  }

  async function confirmarVinculo(clienteId) {
    try {
      await vincularConversaACliente(vincular.id, clienteId)
      notificar('Conversa vinculada ao cliente.')
      setVincular(null)
      recarregar()
    } catch (falha) {
      notificar(falha?.message || String(falha), 'erro')
    }
  }

  // O rascunho é uma aposta: "não existe conversa com esta pessoa". Ela pode
  // perder enquanto a tela está aberta — a mensagem dela chega pelo Realtime, ou
  // simplesmente chegou entre o clique na ficha e o cache atualizar.
  //
  // Quando isso acontece, o certo é trocar pela conversa de verdade. Sem isto o
  // painel diz "vocês ainda não conversaram" enquanto a lista ao lado mostra a
  // conversa com a pessoa — duas telas discordando sobre o mesmo fato.
  //
  // Nada se perde por não fazer nada aqui (a `wa-enviar` acha a conversa pelo
  // número e não duplica); o que se perde é a tela fazer sentido.
  useEffect(() => {
    if (!rascunho) return
    const existente = conversaDoCliente(rascunho.clienteId, { instancia: numero }) ??
      conversaDoNumero(rascunho.numero, { instancia: numero })
    if (!existente) return
    setRascunho(null)
    setAbertaId(existente.id)
  }, [rascunho, lista.length])

  // Abre o cadastro já preenchido com o que o WhatsApp entregou: o nome do
  // perfil e o telefone com máscara. Digitar de novo o que a tela já sabe é o
  // tipo de atrito que faz ninguém cadastrar ninguém.
  function abrirCadastro(conversa) {
    setCadastro({
      ...FORM_CLIENTE_VAZIO,
      nome: conversa.nomeWhatsapp || '',
      telefone: formatarE164(conversa.numero) || conversa.numero || '',
      conversaId: conversa.id,
    })
  }

  async function salvarCadastro(e) {
    e.preventDefault()
    const { conversaId, ...dados } = cadastro
    try {
      const cliente = await cadastrarClienteDaConversa(conversaId, dados)
      setCadastro(null)
      notificar(`${cliente.nome} cadastrado. A conversa agora aparece na ficha dele.`)
      recarregar()
    } catch (falha) {
      notificar(falha?.message || String(falha), 'erro')
    }
  }

  async function alternarArquivo(conversa) {
    const arquivando = !conversa.arquivada
    try {
      await arquivarConversa(conversa.id, arquivando)
      // Some da lista ao arquivar, então não faz sentido continuar aberta.
      if (arquivando) setAbertaId(null)
      notificar(arquivando ? 'Conversa arquivada.' : 'Conversa devolvida à caixa de entrada.')
      recarregar()
    } catch (falha) {
      notificar(falha?.message || String(falha), 'erro')
    }
  }

  // O painel da direita desenha os dois casos com o mesmo componente: a conversa
  // de verdade e o rascunho. O que muda é só de onde vêm os dados.
  const conversaAberta = aberta
    ? {
        ...aberta,
        clienteNome: clientes.get(aberta.clienteId)?.nome || aberta.nomeWhatsapp || '',
        mensagens: mensagensDaConversa(aberta.id),
      }
    : rascunho
      ? { ...rascunho, mensagens: [], rascunho: true }
      : null

  return (
    <Page>
      {/* Sem PageTitle aqui, ao contrário das outras telas.
          O título "WhatsApp" já está na barra de cima, e o componente o esconde
          quando ele repetiria a rota — sobrava uma faixa vazia só para segurar a
          etiqueta de conexão. A etiqueta desceu para o rodapé (ver o fim deste
          arquivo) e a faixa deixou de ter motivo para existir. */}

      {problema && (
        <div className={`mb-4 flex flex-wrap items-start gap-x-3 gap-y-2 text-sm rounded-xl px-3.5 py-3 border bg-slate-100 border-slate-200 ${
          problema.grave ? 'text-red-600' : 'text-amber-600'
        }`}>
          <IconAlert size={16} className="shrink-0 mt-0.5" />
          <span className="min-w-0 flex-1">{problema.texto}</span>
          {/* Conectar só faz sentido quando a Evolution respondeu. Se nem ela
              responde (token trocado, servidor fora), o QR não viria. */}
          {/* O botão principal é sempre o do PRÓPRIO número. Reconectar o de
              outra pessoa ou o da empresa fica como segunda opção, dizendo de
              quem ele é — ler o QR ali troca o celular daquele número para
              todos que o usam. */}
          {problema.semNumero ? (
            <Button className="shrink-0" onClick={() => setConectando({ novo: true })}>
              Conectar o meu número
            </Button>
          ) : !conexao.indisponivel && (
            <div className="flex shrink-0 flex-wrap items-center gap-2">
              {numeroAlheio && semNumeroProprio && (
                <Button onClick={() => setConectando({ novo: true })}>Conectar o meu número</Button>
              )}
              <Button
                variant={numeroAlheio && semNumeroProprio ? 'secondary' : undefined}
                onClick={() => setConectando({ instancia: numero })}
              >
                {numeroAlheio
                  ? `${conexao.conectado ? 'Reconectar' : 'Conectar'} o número ${numeroAtual.empresa ? 'da Empresa' : `de ${numeroAtual.dono}`}`
                  : (conexao.conectado ? 'Reconectar o meu número' : 'Conectar o meu número')}
              </Button>
            </div>
          )}
        </div>
      )}

      <ModalConectar
        open={!!conectando}
        instancia={conectando?.instancia ?? ''}
        novo={!!conectando?.novo}
        aviso={!conectando?.novo && numeroAlheio
          ? `Este é o número ${numeroAtual.empresa ? 'da Empresa' : `de ${numeroAtual.dono}`}, usado por outras pessoas. Só leia o código com o celular dele — para usar o seu WhatsApp, feche e toque em "Conectar o meu número".`
          : ''}
        onConectou={(estado) => {
          // O número recém-conectado passa a ser o em uso: foi para usá-lo que
          // a pessoa conectou.
          if (estado?.instancia && estado.instancia !== numero) escolherNumero(estado.instancia)
        }}
        onClose={() => { setConectando(false); verificarConexao(); carregarNumeros() }}
      />

      <ModalNumeros
        open={escolhendo}
        emUso={numero}
        onClose={() => setEscolhendo(false)}
        onEscolher={escolherNumero}
        onConectarMeu={() => { setEscolhendo(false); setConectando({ novo: true }) }}
      />

      <Modal title="Desconectar o número?" open={confirmarDesconectar} onClose={() => setConfirmarDesconectar(false)}>
        <div className="space-y-4">
          <p className="text-sm text-slate-600">
            O celular{numeroAtual?.nome ? ` de ${numeroAtual.nome}` : ''} sai do sistema — é o mesmo que tocar
            em "Sair" em Dispositivos conectados. As conversas continuam aqui, mas nada entra nem sai
            até alguém ler o QR de novo.
          </p>
          {numeroAlheio && (
            <p className="text-sm font-semibold text-red-600">
              Este não é o seu número: é {numeroAtual.empresa ? 'o da Empresa' : `o de ${numeroAtual.dono}`}.
              Desconectar aqui tira o WhatsApp de todos que atendem por ele.
            </p>
          )}
          <div className="flex justify-end gap-2">
            <Button variant="secondary" onClick={() => setConfirmarDesconectar(false)}>Cancelar</Button>
            <Button variant="danger" onClick={desconectar}>Desconectar</Button>
          </div>
        </div>
      </Modal>

      {/* Duas colunas no desktop; no celular, a lista dá lugar à conversa
          escolhida — o painel lado a lado não cabe em 375px. */}
      {/* A ALTURA, que é o ponto delicado desta tela.
          No desktop o painel preenche o que sobra da janela em vez de ter uma
          altura arbitrária: `70svh` deixava uma faixa morta embaixo, porque 70%
          da tela não tem relação nenhuma com onde a página realmente termina.
          Os 10.25rem descontados são o que existe em volta — 4rem da barra de
          cima, 1.75rem do respiro do topo, mais a linha da etiqueta de conexão e
          o respiro de baixo. O `min-h` segura o caso da janela baixa, em que
          preencher significaria espremer a lista a nada.
          No celular continua `70svh`: lá embaixo há a barra de navegação fixa, e
          a conta seria outra. */}
      <div className="rounded-2xl border border-slate-200 bg-white overflow-hidden grid grid-cols-1 lg:grid-cols-[20rem_1fr] h-[70svh] min-h-[30rem] lg:h-[calc(100svh-10.25rem)]">
        <div className={`min-h-0 flex-col border-r border-slate-200 ${aberta ? 'hidden lg:flex' : 'flex'}`}>
          <header className="shrink-0 flex items-center gap-2 px-4 py-3 border-b border-slate-200">
            <IconMessage size={16} className="text-slate-400" />
            <h3 className="text-sm font-semibold text-slate-900">
              {verArquivadas ? 'Arquivadas' : 'Conversas'}
            </h3>

            <button
              type="button"
              onClick={() => { setVerArquivadas((v) => !v); setAbertaId(null) }}
              className="shrink-0 rounded-lg px-2 py-1 text-[11px] font-semibold text-slate-500 hover:bg-slate-100 hover:text-slate-700 cursor-pointer"
            >
              {verArquivadas ? 'Ver ativas' : 'Ver arquivadas'}
            </button>

            {/* O contador vive aqui, junto da lista que ele conta — e não como
                subtítulo da página. Duas razões:

                  1. Ele fala DESTA lista. Solto lá em cima, sobrava a dúvida de
                     a que ele se referia.
                  2. Zero não vira frase. "Nenhuma mensagem não lida" ocupava uma
                     linha inteira para dizer que não havia nada a dizer — e era
                     o estado mais comum da tela. Sem mensagem nova, o contador
                     simplesmente não existe, e o silêncio já é a informação. */}
            {totalNaoLidas > 0 && (
              <span className="ml-auto inline-flex items-center gap-1.5 rounded-full bg-blue-500/15 pl-1.5 pr-2.5 py-0.5 text-[11px] font-semibold text-blue-600">
                <span className="inline-flex min-w-[1.15rem] h-[1.15rem] items-center justify-center rounded-full bg-blue-500 px-1 text-[10px] font-semibold text-[var(--btn-primary-fg)] tnum">
                  {totalNaoLidas > 99 ? '99+' : totalNaoLidas}
                </span>
                {totalNaoLidas === 1 ? 'não lida' : 'não lidas'}
              </span>
            )}
          </header>

          {/* Busca e, embaixo dos filtros que já existem (Conversas /
              Arquivadas), os funis. Cada botão diz quantas conversas mostraria
              — e conta junto com a busca e com ativas/arquivadas. */}
          <div className="shrink-0 border-b border-slate-200 px-3 py-2.5 space-y-2">
            <CampoBusca
              value={busca}
              onChange={setBusca}
              placeholder="Buscar nome, telefone ou mensagem…"
              aria-label="Buscar conversa"
              atalho={false}
            />
            {/* Quebra em linhas em vez de rolar de lado: a coluna da lista tem
                20rem, e um botão escondido atrás de uma barra de rolagem é um
                funil que ninguém descobre que dá para filtrar. */}
            <div role="group" aria-label="Filtrar por funil" className="flex flex-wrap gap-1">
              {[
                { valor: 'todos', rotulo: 'Todos os funis' },
                ...funisDoFiltro.map((f) => ({ valor: f.id, rotulo: f.nome, cor: f.cor })),
                { valor: 'sem', rotulo: 'Sem funil' },
              ].map(({ valor, rotulo, cor }) => {
                const ativo = filtroFunil === valor
                return (
                  <button
                    key={valor}
                    type="button"
                    aria-pressed={ativo}
                    onClick={() => escolherFiltroFunil(valor)}
                    className={`inline-flex shrink-0 items-center gap-1.5 rounded-full border px-2.5 min-h-8 text-[12px] font-medium whitespace-nowrap cursor-pointer transition-colors ${
                      ativo
                        ? 'border-slate-300 bg-white text-slate-900 ui-card'
                        : 'border-transparent bg-slate-100 text-slate-500 hover:text-slate-900'
                    }`}
                  >
                    {cor && <BolinhaFunil cor={cor} tamanho={7} />}
                    {rotulo}
                    <span className="text-[11px] text-slate-400 tnum">{contagem(valor)}</span>
                  </button>
                )
              })}
            </div>
          </div>

          <ul className="flex-1 min-h-0 overflow-y-auto divide-y divide-slate-100">
            {lista.length === 0 && (
              <Empty>
                {filtrando && todas.length > 0 ? (
                  <>
                    Nenhuma conversa com {!consulta.vazia ? 'essa busca' : 'esse filtro'}.{' '}
                    <button
                      type="button"
                      className="font-medium text-blue-600 hover:underline cursor-pointer"
                      onClick={() => { setBusca(''); escolherFiltroFunil('todos') }}
                    >
                      Ver todas
                    </button>
                  </>
                ) : verArquivadas
                  ? 'Nenhuma conversa arquivada.'
                  : 'Nenhuma conversa ainda. Elas aparecem sozinhas quando alguém escrever para o número.'}
              </Empty>
            )}
            {lista.map((conversa) => {
              const ativa = conversa.id === abertaId
              const cliente = clientes.get(conversa.clienteId)
              const daConversa = etiquetas.get(conversa.id) ?? []
              const nome = cliente?.nome || conversa.nomeWhatsapp || conversa.numero
              return (
                <li key={conversa.id}>
                  <button
                    type="button"
                    onClick={() => setAbertaId(conversa.id)}
                    className={`w-full text-left px-4 py-3 cursor-pointer flex items-start gap-3 ${
                      ativa ? 'bg-[var(--nav-active-bg)]' : 'hover-superficie'
                    }`}
                  >
                    <AvatarConversa conversa={{ ...conversa, clienteNome: cliente?.nome }} size={38} />

                    <div className="min-w-0 flex-1">
                      <div className="flex items-baseline justify-between gap-2">
                        {/* O item ativo usa a superfície azulada da navegação, que
                            é clara — o texto tem que trocar de cor junto, senão
                            some no tema escuro. */}
                        <span className={`text-sm font-semibold truncate ${ativa ? 'text-[var(--nav-active-fg)]' : 'text-slate-900'}`}>
                          {nome}
                        </span>
                        <span className={`shrink-0 text-[11px] tnum ${ativa ? 'text-[var(--nav-active-fg)] opacity-70' : 'text-slate-400'}`}>
                          {quando(conversa.ultimaEm)}
                        </span>
                      </div>
                      <div className="mt-0.5 flex items-center justify-between gap-2">
                        <span className={`text-xs truncate ${ativa ? 'text-[var(--nav-active-fg)] opacity-80' : 'text-slate-500'}`}>
                          {conversa.ultimaPrevia}
                        </span>
                        {Number(conversa.naoLidas || 0) > 0 && (
                          <span className="shrink-0 inline-flex min-w-5 h-5 items-center justify-center rounded-full bg-blue-500 px-1.5 text-[11px] font-semibold text-[var(--btn-primary-fg)] tnum">
                            {conversa.naoLidas}
                          </span>
                        )}
                      </div>
                      <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                        {/* "Funil · Etapa" na própria lista, na cor do funil: dá
                            para varrer a caixa de entrada sabendo quem está em
                            proposta, quem já comprou e quem é só suporte. Um
                            negócio aberto em cada funil = uma etiqueta para
                            cada; sem nenhum aberto, a do último negócio. */}
                        {daConversa.map((e) => (
                          <EtiquetaFunil key={e.chave} cor={e.cor} funil={e.funil} etapa={e.etapa} />
                        ))}
                        {!cliente && (
                          <span className="inline-block rounded-md bg-slate-100 border border-slate-200 px-1.5 py-0.5 text-[10px] font-semibold text-amber-600">
                            sem cadastro
                          </span>
                        )}
                        {clienteInativo(cliente) && (
                          <span className="inline-block rounded-md bg-slate-100 border border-slate-200 px-1.5 py-0.5 text-[10px] font-semibold text-slate-500">
                            inativo
                          </span>
                        )}
                      </div>
                    </div>
                  </button>
                </li>
              )
            })}
          </ul>
        </div>

        <div className={`min-h-0 flex-col ${conversaAberta ? 'flex' : 'hidden lg:flex'}`}>
          {conversaAberta ? (
            <>
              <CabecalhoConversa
                conversa={conversaAberta}
                onVoltar={() => { setAbertaId(null); setRascunho(null) }}
                // Vincular, cadastrar e arquivar só existem para conversa que já
                // existe no banco. No rascunho não há o que arquivar, e a pessoa
                // já é cliente — sem estas, o menu inteiro some (ver temMenu).
                onVincular={aberta ? () => setVincular(aberta) : undefined}
                onCadastrar={aberta ? () => abrirCadastro(aberta) : undefined}
                onArquivar={aberta ? () => alternarArquivo(aberta) : undefined}
                // O botão que leva ao negócio, com a cor, o funil e a etapa.
                // Vale também para o LEAD (sem cadastro): o negócio dele é o
                // que nasceu da conversa.
                acoes={(() => {
                  const negocio = aberta ? oportunidadeDaConversa(aberta.id, aberta.clienteId) : null
                  if (!negocio && !conversaAberta.clienteId) return null
                  return (
                    <EtapaOportunidade
                      clienteId={conversaAberta.clienteId}
                      oportunidade={negocio ?? undefined}
                      onMudou={recarregar}
                    />
                  )
                })()}
              />

              {/* Os recados internos ficam ENTRE o cabeçalho e as mensagens, e
                  não numa aba: aviso que exige um clique para ser visto não
                  cumpre o papel de avisar. Quem abre a conversa esbarra nele
                  antes de começar a atender, que é o momento em que ele
                  importa. */}
              {/* Inativo que volta a escrever é a chance de reativar — ou o
                  aviso de não oferecer nada a quem pediu para não ser procurado.
                  Nos dois casos, quem atende precisa saber antes de responder. */}
              {clienteInativo(clientes.get(conversaAberta.clienteId)) && (
                <p className="flex flex-wrap items-center gap-x-2 gap-y-1 border-b border-slate-200 bg-slate-100 px-4 py-2 text-xs text-slate-600">
                  <span className="font-semibold">{textoInativacao(clientes.get(conversaAberta.clienteId))}</span>
                  <Link to={`/clientes/${conversaAberta.clienteId}`} className="font-medium text-blue-600 hover:underline">
                    Abrir ficha
                  </Link>
                </p>
              )}
              <NotasDaConversa conversa={conversaAberta} aoMudar={recarregar} />
              {carregando ? (
                <p className="flex-1 text-sm text-slate-500 text-center py-10">Carregando a conversa…</p>
              ) : (
                <ConversaWhatsApp
                  conversa={conversaAberta}
                  onEnviar={enviar}
                  aviso={enviando ? <p className="text-[11px] font-semibold text-slate-500">Enviando…</p> : null}
                />
              )}
            </>
          ) : (
            <div className="flex-1 flex items-center justify-center">
              <p className="text-sm text-slate-500">Escolha uma conversa.</p>
            </div>
          )}
        </div>
      </div>

      {/* O estado da conexão, no rodapé.
          É informação ambiente: você quer poder conferir que o número está no ar,
          mas não precisa disso na frente dos olhos toda vez que abre a tela — o
          que importa aqui são as conversas. Quando há problema de verdade, o
          aviso vermelho lá em cima é que chama, e este continua embaixo dizendo
          o mesmo em voz baixa. */}
      {/* E as ações do número em uso, ao lado do estado dele: trocar de número
          (a gestão, ou quem ainda não conectou o seu), reiniciar a conexão que
          parou de receber, desconectar o celular. */}
      {conexao && !conexao.semNumero && (
        <div className="mt-3 flex flex-wrap items-center justify-end gap-x-1 gap-y-2">
          <Badge color={conexao.conectado ? 'green' : (conexao.indisponivel ? 'amber' : 'red')}>
            {numeroAtual && !numeroAtual.meu ? `${numeroAtual.dono} · ` : ''}
            {conexao.conectado
              ? `Conectado${conexao.nome ? ` — ${conexao.nome}` : ''}`
              : (conexao.indisponivel ? 'Não foi possível verificar' : 'Desconectado')}
          </Badge>
          {/* Quem está no número de outro e ainda não tem o seu: o convite
              fica sempre à mão, e não só dentro de "Trocar número". */}
          {semNumeroProprio && (
            <button type="button" className={`${acaoDoNumero} !text-blue-600`} onClick={() => setConectando({ novo: true })}>
              Conectar o meu número
            </button>
          )}
          {(numeros?.gestao || (numeros?.numeros?.length ?? 0) > 1) && (
            <button type="button" className={acaoDoNumero} onClick={() => setEscolhendo(true)}>
              Trocar número
            </button>
          )}
          {conexao.conectado && (
            <button type="button" className={acaoDoNumero} disabled={!!mexendo} onClick={reiniciar}>
              {mexendo === 'reiniciar' ? 'Reiniciando…' : 'Reiniciar'}
            </button>
          )}
          {conexao.conectado && (
            <button
              type="button"
              className={`${acaoDoNumero} hover:!text-red-600`}
              disabled={!!mexendo}
              onClick={() => setConfirmarDesconectar(true)}
            >
              {mexendo === 'desconectar' ? 'Desconectando…' : 'Desconectar'}
            </button>
          )}
        </div>
      )}

      <Modal title="Cadastrar como cliente" open={!!cadastro} onClose={() => setCadastro(null)}>
        {cadastro && (
          <form onSubmit={salvarCadastro} className="space-y-4">
            <p className="text-sm text-slate-600">
              Nome e telefone vieram do WhatsApp — confira e complete o que faltar. Ao salvar,
              a conversa passa a aparecer na ficha dele, e a negociação que já existe no CRM
              vira dele em vez de continuar como lead.
            </p>
            <ClienteFormFields
              form={cadastro}
              set={(campo) => (e) => setCadastro((atual) => ({ ...atual, [campo]: e.target.value }))}
              onEnderecoEncontrado={(dados) => setCadastro((atual) => ({ ...atual, ...dados }))}
            />
            <div className="flex justify-end gap-2 pt-2">
              <Button type="button" variant="secondary" onClick={() => setCadastro(null)}>Cancelar</Button>
              <Button type="submit">Salvar</Button>
            </div>
          </form>
        )}
      </Modal>

      {vincular && (
        <Modal open title="Vincular conversa a um cliente" onClose={() => setVincular(null)}>
          <p className="text-sm text-slate-600 mb-3">
            O número <strong>{vincular.numero}</strong> não casou com nenhum cadastro. Escolha de
            quem ele é — a partir daí a conversa aparece na ficha e no CRM desse cliente.
          </p>
          <ClienteBusca
            clientes={clientes.list()}
            value=""
            onChange={(id) => id && confirmarVinculo(id)}
          />
          <div className="flex justify-end mt-4">
            <Button variant="secondary" onClick={() => setVincular(null)}>Cancelar</Button>
          </div>
        </Modal>
      )}
    </Page>
  )
}
