// Monta o ambiente de DEMONSTRAÇÃO: uma unidade "Demonstração", um login de
// distribuidor dentro dela e uma carteira de clientes fictícios com tudo o que
// o sistema sabe fazer — trocas de refil atrasadas e previstas, serviço hoje,
// reagendamento, venda com duas formas de pagamento, orçamento em aberto,
// negócios em todas as etapas do CRM, cliente inativo, tarefas atrasadas.
//
// Por que distribuidor, e não gestão: o banco é o de produção. A gestão vê
// TODAS as unidades, então uma demonstração com login de gestão mostraria os
// clientes reais na tela. O distribuidor só enxerga a própria unidade — e o RLS
// (sql/031) garante isso no banco, não só na interface. O preço é que
// Financeiro, WhatsApp e Equipe ficam fora da demonstração.
//
// Rodar de novo é seguro: apaga a carteira de demonstração anterior e monta
// outra, com as datas relativas a HOJE (o "atrasado" continua atrasado).
// Para tirar tudo do banco: scripts/demo/apagar-demo.mjs.
//
//   node scripts/demo/criar-demo.mjs
//
// Precisa de SUPABASE_SERVICE_ROLE_KEY no .env (ignora o RLS — por isso o
// script grava `unidade_id` explicitamente em cada cliente).

import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { totaisDaVenda, planoDePagamentos, resumoDosPagamentos, somarMeses } from '../../src/data/financeiro.js'
import { conectar, UNIDADE_DEMO, USUARIO_DEMO, apagarCarteira } from './comum.mjs'

const AQUI = path.dirname(fileURLToPath(import.meta.url))
const ARQUIVO_ACESSO = path.join(AQUI, '.acesso-demo.txt')
const AUTOR = 'demo'

const sb = conectar()

// ---- datas relativas a hoje ------------------------------------------------
const iso = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
const HOJE = iso(new Date())
const dia = (n) => { const d = new Date(); d.setDate(d.getDate() + n); return iso(d) }
const mes = (n) => somarMeses(HOJE, n)

async function falhar(passo, error) {
  if (error) throw new Error(`${passo}: ${error.message}`)
}

// A unidade vai em TODA linha, não só no cliente: com a service_role não há
// usuário, e o trigger `definir_unidade` jogaria na Waterfall o que não tem
// cliente (o lead sem cadastro, por exemplo).
let unidadeDaCarteira = null
const TABELAS_SEM_UNIDADE = ['unidades']

async function inserir(tabela, linhas) {
  const lista = (Array.isArray(linhas) ? linhas : [linhas]).map((l) =>
    unidadeDaCarteira && !TABELAS_SEM_UNIDADE.includes(tabela) ? { unidade_id: unidadeDaCarteira, ...l } : l)
  const { data, error } = await sb.from(tabela).insert(lista).select()
  await falhar(`inserir em ${tabela}`, error)
  return Array.isArray(linhas) ? data : data[0]
}

// ---- 1. unidade e login ----------------------------------------------------
async function garantirUnidade() {
  const { data } = await sb.from('unidades').select('id').eq('nome', UNIDADE_DEMO).maybeSingle()
  if (data) return data.id
  const nova = await inserir('unidades', { nome: UNIDADE_DEMO, tipo: 'distribuidor', ativa: true })
  return nova.id
}

async function garantirLogin(unidadeId) {
  const { data: perfil } = await sb.from('perfis').select('user_id').eq('usuario', USUARIO_DEMO).maybeSingle()
  const senha = process.env.DEMO_SENHA || `demo-${randomBytes(4).toString('hex')}`

  let userId = perfil?.user_id
  if (userId) {
    const { error } = await sb.auth.admin.updateUserById(userId, { password: senha })
    await falhar('trocar senha do demo', error)
  } else {
    const { data, error } = await sb.auth.admin.createUser({
      email: `${USUARIO_DEMO}@waterfall.app`,
      password: senha,
      email_confirm: true,
      user_metadata: { nome: 'Demonstração' },
    })
    await falhar('criar login demo', error)
    userId = data.user.id
  }

  // O trigger da 030 cria o perfil sem papel; aqui ele vira distribuidor da
  // unidade de demonstração — o mesmo que a Edge Function `usuarios` faz.
  const { error } = await sb.from('perfis')
    .update({ nome: 'Demonstração', usuario: USUARIO_DEMO, papel: 'distribuidor', unidade_id: unidadeId, ativo: true })
    .eq('user_id', userId)
  await falhar('configurar perfil demo', error)

  // Fora do git (.gitignore): o repositório é público.
  fs.writeFileSync(ARQUIVO_ACESSO, `usuário: ${USUARIO_DEMO}\nsenha:   ${senha}\n`)
  return userId
}

// ---- 2. catálogo (o real, só leitura) --------------------------------------
// Produtos de teste próprios, marcados "(DEMO)" — a demonstração não usa o
// catálogo real. Recriados a cada rodada (a carteira que os usava já foi
// apagada antes).
async function criarProdutosDemo() {
  await sb.from('produtos').delete().like('nome', '%(DEMO)')
  const pares = [
    ['Purificador Bancada Compact', 1290, 'Refil Compact', 189, 6, 'branco'],
    ['Purificador Parede Gelada', 2490, 'Refil Gelada Plus', 249, 6, 'inox'],
    ['Purificador Alcalino Premium', 4890, 'Kit Refil Alcalino', 490, 12, 'preto'],
    ['Filtro Central Residencial', 3590, 'Carga Filtro Central', 690, 12, ''],
  ]
  const criados = []
  for (const [i, [ap, vAp, rf, vRf, meses, cor]] of pares.entries()) {
    const [aparelho] = (await sb.from('produtos').insert({ nome: `${ap} (DEMO)`, tipo: 'aparelho', valor: vAp, codigo: `DEMO-A${i + 1}`, unidade: 'un', cor: cor || null }).select()).data
    const { data: [refil], error } = await sb.from('produtos').insert({ nome: `${rf} (DEMO)`, tipo: 'refil', valor: vRf, intervalo_troca_meses: meses,
      codigo: `DEMO-R${i + 1}`, unidade: 'un', compativeis_ids: [aparelho.id], aparelho_compativel_id: aparelho.id }).select()
    await falhar('criar produto demo', error)
    await sb.from('produtos').update({ compativeis_ids: [refil.id] }).eq('id', aparelho.id)
    criados.push({ ...aparelho, compativeis_ids: [refil.id] }, refil)
  }
  return criados
}

async function escolherProdutos() {
  const data = await criarProdutosDemo()
  const aparelhos = data.filter((p) => p.tipo === 'aparelho' && Number(p.valor) > 0)
  const refis = data.filter((p) => p.tipo === 'refil' && Number(p.valor) > 0)
  const porId = new Map(data.map((p) => [p.id, p]))

  // Pares aparelho → refil compatível, pelas duas listas (compativeis_ids nos
  // dois sentidos, e a coluna antiga aparelho_compativel_id no refil).
  const refilDe = (ap) => {
    const ids = [...(ap.compativeis_ids ?? [])]
    for (const r of refis) {
      if (r.aparelho_compativel_id === ap.id || (r.compativeis_ids ?? []).includes(ap.id)) ids.push(r.id)
    }
    return ids.map((id) => porId.get(id)).find((p) => p?.tipo === 'refil' && Number(p.valor) > 0)
  }
  const pares = aparelhos.map((ap) => ({ aparelho: ap, refil: refilDe(ap) })).filter((p) => p.refil)
  pares.sort((a, b) => Number(a.aparelho.valor) - Number(b.aparelho.valor))
  const [barato, medio, outro, caro] = pares
  return { barato, medio, outro, caro }
}

const meses = (par) => Number(par.refil.intervalo_troca_meses) || 6

// ---- 3. a carteira ---------------------------------------------------------
async function montarCarteira(unidadeId, P) {
  const C = (dados) => ({ unidade_id: unidadeId, criado_por: AUTOR, uf: 'SC', cidade: 'Itajaí', ...dados })
  const tel = (n) => `(47) 90000-${String(n).padStart(4, '0')}`

  const clientes = await inserir('clientes', [
    C({ nome: 'Ana Paula Ribeiro (DEMO)', telefone: tel(1), telefones: [{ numero: tel(1), rotulo: 'celular' }, { numero: tel(11), rotulo: 'trabalho' }],
        email: 'ana.demo@exemplo.com', cpf_cnpj: '111.444.777-35', endereco: 'Rua das Palmeiras', numero_complemento: '120', bairro: 'Centro', cep: '88301-000',
        nascimento: '1985-' + HOJE.slice(5), conjuge_nome: 'Ricardo Ribeiro', conjuge_telefone: tel(21), conjuge_nascimento: '1983-04-12',
        observacoes: 'Prefere atendimento à tarde. Tem cachorro bravo — tocar a campainha e esperar.' }),
    C({ nome: 'Carlos Eduardo Mendes (DEMO)', telefone: tel(2), telefones: [{ numero: tel(2), rotulo: '' }],
        endereco: 'Av. Beira Rio', numero_complemento: '800 ap 302', bairro: 'Fazenda', cep: '88302-000' }),
    C({ nome: 'Restaurante Sabor da Serra Ltda (DEMO)', telefone: tel(3), telefones: [{ numero: tel(3), rotulo: 'gerente' }],
        cpf_cnpj: '11.222.333/0001-81', email: 'contato@sabor-demo.com', endereco: 'Rua Hercílio Luz', numero_complemento: '45', bairro: 'Centro', cep: '88301-100',
        observacoes: 'Falar com o gerente, Sr. Paulo. Instalação só antes das 10h.' }),
    C({ nome: 'Juliana Costa (DEMO)', telefone: tel(4), telefones: [{ numero: tel(4), rotulo: '' }], cidade: 'Balneário Camboriú', bairro: 'Pioneiros', endereco: 'Rua 3100', numero_complemento: '210' }),
    C({ nome: 'Roberto Almeida (DEMO)', telefone: tel(5), telefones: [{ numero: tel(5), rotulo: '' }], bairro: 'São Vicente', endereco: 'Rua Blumenau', numero_complemento: '1500' }),
    C({ nome: 'Fernanda Lima (DEMO)', telefone: tel(6), telefones: [{ numero: tel(6), rotulo: '' }], cidade: 'Navegantes', bairro: 'Gravatá' }),
    C({ nome: 'Marcos Vinícius Souza (DEMO)', telefone: tel(7), telefones: [{ numero: tel(7), rotulo: '' }], bairro: 'Cordeiros' }),
    C({ nome: 'Patrícia Gomes (DEMO)', telefone: tel(8), telefones: [{ numero: tel(8), rotulo: '' }], bairro: 'Dom Bosco', endereco: 'Rua Uruguai', numero_complemento: '77',
        inativo_em: dia(-40), motivo_inativacao: 'mudou', obs_inativacao: 'Mudou para Curitiba. Levou o aparelho.' }),
    C({ nome: 'Lucas Martins (DEMO)', telefone: tel(9), telefones: [{ numero: tel(9), rotulo: '' }], bairro: 'Ressacada', endereco: 'Rua Estefano José Vanolli', numero_complemento: '330' }),
    C({ nome: 'Clínica Bem Estar (DEMO)', telefone: tel(10), telefones: [{ numero: tel(10), rotulo: 'recepção' }, { numero: tel(30), rotulo: 'Dra. Helena' }],
        cpf_cnpj: '22.333.444/0001-90', bairro: 'Vila Operária', endereco: 'Rua Lauro Müller', numero_complemento: '900 sala 4' }),
    C({ nome: 'Beatriz Santos (DEMO)', telefone: tel(12), telefones: [{ numero: tel(12), rotulo: '' }], cidade: 'Balneário Camboriú', bairro: 'Centro', endereco: 'Av. Brasil', numero_complemento: '1200',
        nascimento: '1990-' + dia(3).slice(5) }),
    C({ nome: 'João Pedro Oliveira (DEMO)', telefone: tel(13), telefones: [{ numero: tel(13), rotulo: '' }], bairro: 'Cidade Nova' }),
  ])
  const [ana, carlos, restaurante, juliana, roberto, fernanda, marcos, patricia, lucas, clinica, beatriz, joao] = clientes

  // -- equipamentos instalados (a base do ciclo de refil) --
  // Instalação antiga + intervalo do refil decide se a troca está atrasada,
  // vencendo agora ou longe. O intervalo vai explícito no equipamento para a
  // previsão não depender do vínculo do catálogo.
  const eq = (cliente, par, instalacao, ultimaTroca = null) => ({
    cliente_id: cliente.id, produto_id: par.aparelho.id, data_instalacao: instalacao,
    data_ultima_troca: ultimaTroca, intervalo_troca_meses: meses(par),
  })
  const equipamentos = await inserir('equipamentos', [
    eq(ana, P.medio, mes(-meses(P.medio) * 2 - 1), mes(-meses(P.medio) - 1)),    // troca ATRASADA há ~1 mês
    eq(carlos, P.barato, mes(-meses(P.barato)), null),                           // troca vencendo agora
    eq(clinica, P.caro, mes(-30), mes(-meses(P.caro) + 2)),                      // troca daqui a 2 meses
    eq(clinica, P.barato, mes(-14), mes(-2)),                                    // 2º aparelho da clínica
    eq(lucas, P.outro, mes(-meses(P.outro) - 3), null),                          // troca ATRASADA há 3 meses
    eq(patricia, P.barato, mes(-20), mes(-8)),                                   // inativa: não deve alarmar
  ])
  const [eqAna, eqCarlos, eqClinica1, eqClinica2, eqLucas] = equipamentos

  // -- atividades (diário de trabalho) --
  const at = (dados) => ({ criado_por: AUTOR, responsavel: AUTOR, ...dados })
  const atividades = await inserir('atividades', [
    // a que abre a corrente de origem do restaurante
    at({ data: dia(-35), tipo: 'ligacao', titulo: 'Restaurante pediu orçamento de filtro', status: 'concluida', resultado: 'sucesso', concluida_em: dia(-35),
         cliente_id: restaurante.id, descricao: 'Gerente ligou indicado pela Clínica Bem Estar. Quer filtro para a cozinha.' }),
    at({ data: dia(-60), tipo: 'visita', titulo: 'Visita técnica — conferir pressão da água', status: 'concluida', resultado: 'sucesso', concluida_em: dia(-60), cliente_id: ana.id }),
    at({ data: dia(-12), tipo: 'whatsapp', titulo: 'Avisei que a troca do refil venceu', status: 'concluida', resultado: 'retornar', concluida_em: dia(-12),
         cliente_id: ana.id, descricao: 'Disse que vai ver com o marido e responde.' }),
    at({ data: dia(-3), tipo: 'tarefa', titulo: 'Ligar de novo para a Ana sobre a troca', status: 'pendente', cliente_id: ana.id }),       // ATRASADA
    at({ data: dia(-1), tipo: 'ligacao', titulo: 'Cobrar retorno do orçamento', status: 'pendente', cliente_id: juliana.id }),             // ATRASADA
    at({ data: HOJE, hora: '10:00', tipo: 'ligacao', titulo: 'Confirmar visita de amanhã', status: 'pendente', cliente_id: beatriz.id }),
    at({ data: HOJE, hora: '16:30', tipo: 'reuniao', titulo: 'Apresentar linha comercial ao restaurante', status: 'pendente', cliente_id: restaurante.id }),
    at({ data: dia(2), tipo: 'whatsapp', titulo: 'Mandar fotos do modelo de bancada', status: 'pendente', cliente_id: fernanda.id }),
    at({ data: dia(5), tipo: 'tarefa', titulo: 'Retornar ao João sobre o desconto', status: 'pendente', cliente_id: joao.id }),
    at({ data: dia(-8), tipo: 'ligacao', titulo: 'Primeiro contato — veio pelo Instagram', status: 'concluida', resultado: 'retornar', concluida_em: dia(-8), cliente_id: joao.id }),
    at({ data: dia(-20), tipo: 'nota', titulo: 'Cliente achou caro, vai pesquisar', status: 'concluida', concluida_em: dia(-20), cliente_id: marcos.id }),
    at({ data: dia(-6), tipo: 'whatsapp', titulo: 'Respondeu pedindo para remarcar', status: 'concluida', resultado: 'sucesso', concluida_em: dia(-6), cliente_id: roberto.id }),
    at({ data: dia(-40), tipo: 'nota', titulo: 'Cliente inativado', status: 'concluida', concluida_em: dia(-40), cliente_id: patricia.id,
         descricao: 'Mudou para Curitiba. Levou o aparelho.' }),
  ])
  const origemRestaurante = atividades[0]

  // -- CRM: funis e etapas são globais; usa o funil de vendas padrão --
  const { data: funis } = await sb.from('funis').select('id,nome')
  const { data: etapas } = await sb.from('funil_etapas').select('funil_id,chave,tipo,ordem')
  // O funil com mais etapas abertas é o que mostra melhor o quadro.
  const abertasDe = (f) => etapas.filter((e) => e.funil_id === f.id && e.tipo === 'aberta').sort((a, b) => a.ordem - b.ordem)
  const funil = [...funis].sort((a, b) => abertasDe(b).length - abertasDe(a).length)[0]
  const abertas = abertasDe(funil).map((e) => e.chave)
  const etapa = (i) => abertas[Math.min(i, abertas.length - 1)]

  const op = (dados) => ({ criado_por: AUTOR, responsavel: AUTOR, funil_id: funil.id, canal: 'whatsapp', ...dados })
  const totalRest = Number(P.caro.aparelho.valor) + Number(P.caro.refil.valor) * 2 - 150
  const oportunidades = await inserir('oportunidades', [
    op({ cliente_id: fernanda.id, titulo: 'Purificador de bancada', etapa: etapa(0), valor_estimado: Number(P.barato.aparelho.valor), canal: 'instagram', ordem: 1000, produto_id: P.barato.aparelho.id }),
    op({ cliente_id: joao.id, titulo: 'Filtro para apartamento novo', etapa: etapa(1), valor_estimado: Number(P.medio.aparelho.valor), canal: 'instagram', ordem: 1000,
         data_prevista: dia(7), origem_atividade_id: atividades[9].id }),
    op({ cliente_id: beatriz.id, titulo: 'Troca do aparelho antigo', etapa: etapa(2), valor_estimado: Number(P.outro.aparelho.valor), canal: 'indicacao', ordem: 1000 }),
    op({ cliente_id: ana.id, titulo: 'Troca de refil vencida', etapa: etapa(3), valor_estimado: Number(P.medio.refil.valor), ordem: 1000 }),
    op({ cliente_id: juliana.id, titulo: 'Orçamento enviado — purificador premium', etapa: etapa(4), valor_estimado: Number(P.caro.aparelho.valor), canal: 'site', ordem: 1000,
         data_prevista: dia(3) }),
    op({ cliente_id: null, contato_nome: 'Mariana (lead do site)', contato_telefone: '5547900000014', titulo: 'Lead sem cadastro', etapa: etapa(0), canal: 'site', ordem: 2000 }),
    op({ cliente_id: restaurante.id, titulo: 'Filtro industrial para a cozinha', etapa: 'ganho', valor_estimado: totalRest, canal: 'indicacao', ordem: 1000,
         fechada_em: dia(-20), origem_atividade_id: origemRestaurante.id }),
    op({ cliente_id: marcos.id, titulo: 'Purificador de parede', etapa: 'perdido', valor_estimado: Number(P.medio.aparelho.valor), canal: 'telefone', ordem: 1000,
         fechada_em: dia(-15), motivo_perda: 'preco', observacoes: 'Comprou um modelo mais simples no mercado.' }),
  ])
  const opRestaurante = oportunidades[6]

  // -- venda confirmada do restaurante: entrada em dinheiro + cartão 3x --
  const itens = [
    { produtoId: P.caro.aparelho.id, descricao: P.caro.aparelho.nome.trim(), quantidade: 1, valorUnitario: Number(P.caro.aparelho.valor), desconto: 0, unidade: P.caro.aparelho.unidade || 'un' },
    { produtoId: P.caro.refil.id, descricao: P.caro.refil.nome.trim(), quantidade: 2, valorUnitario: Number(P.caro.refil.valor), desconto: 0, unidade: P.caro.refil.unidade || 'un' },
  ]
  const totais = totaisDaVenda(itens, 150, 0)
  const dataVenda = dia(-20)
  const pagamentos = [
    { forma: 'dinheiro', valor: 500, parcelas: 1, primeiroVencimento: '', entrada: true },
    { forma: 'cartao', valor: Math.round((totais.total - 500) * 100) / 100, parcelas: 3, primeiroVencimento: dia(10), entrada: false },
  ]
  const resumo = resumoDosPagamentos(pagamentos, dataVenda)

  const venda = await inserir('vendas', {
    cliente_id: restaurante.id, data: dataVenda, tipo: 'venda', canal: 'whatsapp', status: 'confirmada',
    subtotal: totais.subtotal, desconto: 150, frete: 0, total: totais.total,
    forma_pagamento: resumo.formaPagamento, condicao: resumo.condicao, entrada: resumo.entrada,
    parcelas: resumo.parcelas, primeiro_vencimento: resumo.primeiroVencimento, pagamentos,
    consultor: 'Demonstração', entrega_tipo: 'endereco_cliente', observacoes: 'Instalar antes das 10h.',
    criado_por: AUTOR, origem_atividade_id: origemRestaurante.id, lancar_financeiro: true, oportunidade_id: opRestaurante.id,
  })
  await inserir('venda_itens', itens.map((i, ordem) => ({
    venda_id: venda.id, produto_id: i.produtoId, descricao: i.descricao, quantidade: i.quantidade,
    valor_unitario: i.valorUnitario, desconto: i.desconto, valor_total: i.quantidade * i.valorUnitario - i.desconto,
    ordem, unidade: i.unidade,
  })))
  await sb.from('oportunidades').update({ venda_id: venda.id }).eq('id', opRestaurante.id)

  // O mesmo plano que salvarVenda gera; a entrada já entrou no caixa.
  const plano = planoDePagamentos({ descricao: 'Venda', clienteId: restaurante.id, pagamentos, data: dataVenda, origem: 'venda' })
  await inserir('lancamentos', plano.map((l, i) => ({
    tipo: l.tipo, status: i === 0 ? 'realizado' : 'previsto', descricao: l.descricao, categoria: l.categoria,
    valor: l.valor, vencimento: l.vencimento || null, data_pagamento: i === 0 ? dataVenda : null,
    forma_pagamento: l.formaPagamento, parcela: l.parcela, parcelas: l.parcelas, origem: 'venda',
    cliente_id: restaurante.id, venda_id: venda.id, criado_por: AUTOR,
  })))

  // -- orçamento em aberto (Juliana) --
  const itensOrc = [{ produtoId: P.caro.aparelho.id, descricao: P.caro.aparelho.nome.trim(), quantidade: 1, valorUnitario: Number(P.caro.aparelho.valor), desconto: 0 }]
  const totOrc = totaisDaVenda(itensOrc, 0, 0)
  const orcamento = await inserir('vendas', {
    cliente_id: juliana.id, data: dia(-4), validade_dias: 15, tipo: 'orcamento', canal: 'whatsapp', status: 'proposta',
    subtotal: totOrc.subtotal, desconto: 0, frete: 0, total: totOrc.total, forma_pagamento: 'cartao', condicao: 'parcelado',
    entrada: 0, parcelas: 10, primeiro_vencimento: dia(26),
    pagamentos: [{ forma: 'cartao', valor: totOrc.total, parcelas: 10, primeiroVencimento: '', entrada: false }],
    criado_por: AUTOR, lancar_financeiro: true, oportunidade_id: oportunidades[4].id,
  })
  await inserir('venda_itens', [{ venda_id: orcamento.id, produto_id: P.caro.aparelho.id, descricao: itensOrc[0].descricao, quantidade: 1,
    valor_unitario: itensOrc[0].valorUnitario, desconto: 0, valor_total: itensOrc[0].valorUnitario, ordem: 0, unidade: 'un' }])

  // -- serviços (agenda) --
  const ag = (dados) => ({
    criado_por: AUTOR, status: 'agendado', forma_pagamento: 'pix', parcelas: 1, status_pagamento: 'pendente',
    lancar_financeiro: false, valor: 0, produto_quantidades: {}, automatico: false, ...dados,
    produto_ids: dados.produto_ids ?? (dados.produto_id ? [dados.produto_id] : []),
  })
  const servicos = await inserir('agendamentos', [
    // 0: instalação do restaurante, gerada pela venda (valor zero: quem cobra é a venda)
    ag({ cliente_id: restaurante.id, data: dia(1), hora: '08:30', tipo: 'instalacao', produto_id: P.caro.aparelho.id,
         produto_ids: [P.caro.aparelho.id, P.caro.refil.id], produto_quantidades: { [P.caro.refil.id]: 2 },
         venda_origem_id: venda.id, origem_atividade_id: origemRestaurante.id, observacoes: 'Instalação da venda. Levar 2 refis.' }),
    // 1: visita HOJE
    ag({ cliente_id: lucas.id, data: HOJE, hora: '14:00', tipo: 'troca_refil', produto_id: P.outro.refil.id, valor: Number(P.outro.refil.valor),
         forma_pagamento: 'pix', lancar_financeiro: true, equipamento_id: eqLucas.id, observacoes: 'Troca atrasada — cliente confirmou por telefone.' }),
    // 2: amanhã
    ag({ cliente_id: beatriz.id, data: dia(1), hora: '15:00', tipo: 'visita', observacoes: 'Avaliar troca do aparelho antigo.' }),
    // 3: troca prevista automática (ciclo de refil) do Carlos
    ag({ cliente_id: carlos.id, data: dia(6), tipo: 'troca_refil', produto_id: P.barato.refil.id, automatico: true,
         observacoes: 'Troca programada automaticamente.', equipamento_id: eqCarlos.id, lancar_financeiro: true }),
    // 4: troca prevista da clínica
    ag({ cliente_id: clinica.id, data: mes(2), tipo: 'troca_refil', produto_id: P.caro.refil.id, automatico: true,
         observacoes: 'Troca programada automaticamente.', equipamento_id: eqClinica1.id, lancar_financeiro: true }),
    // 5: instalação concluída da Ana (histórico)
    ag({ cliente_id: ana.id, data: mes(-meses(P.medio) * 2 - 1), tipo: 'instalacao', status: 'concluido', concluido_em: mes(-meses(P.medio) * 2 - 1),
         produto_id: P.medio.aparelho.id, valor: Number(P.medio.aparelho.valor), forma_pagamento: 'cartao', parcelas: 1,
         status_pagamento: 'pago', equipamento_id: eqAna.id }),
    // 6: troca concluída da Ana (histórico do equipamento)
    ag({ cliente_id: ana.id, data: mes(-meses(P.medio) - 1), tipo: 'troca_refil', status: 'concluido', concluido_em: mes(-meses(P.medio) - 1),
         produto_id: P.medio.refil.id, valor: Number(P.medio.refil.valor), forma_pagamento: 'pix', status_pagamento: 'pago', equipamento_id: eqAna.id }),
    // 7: troca concluída da clínica, paga
    ag({ cliente_id: clinica.id, data: mes(-meses(P.caro) + 2), tipo: 'troca_refil', status: 'concluido', concluido_em: mes(-meses(P.caro) + 2),
         produto_id: P.caro.refil.id, valor: Number(P.caro.refil.valor), forma_pagamento: 'boleto', status_pagamento: 'pago',
         lancar_financeiro: true, equipamento_id: eqClinica1.id }),
    // 8: cancelado
    ag({ cliente_id: marcos.id, data: dia(-15), tipo: 'visita', status: 'cancelado', observacoes: 'Cliente desistiu da compra.' }),
  ])

  // Reagendamento do Roberto: o dia original fica como "reagendado" e um
  // serviço novo nasce na data combinada, ligados nos dois sentidos.
  const original = await inserir('agendamentos', ag({ cliente_id: roberto.id, data: dia(-5), hora: '09:00', tipo: 'visita', status: 'reagendado',
    motivo_reagendamento: 'Cliente viajou e pediu para remarcar.', observacoes: 'Demonstração do purificador.' }))
  const novo = await inserir('agendamentos', ag({ cliente_id: roberto.id, data: dia(4), hora: '09:00', tipo: 'visita',
    reagendado_de_id: original.id, observacoes: 'Demonstração do purificador.' }))
  await sb.from('agendamentos').update({ reagendado_para_id: novo.id }).eq('id', original.id)

  // Recebimentos dos serviços concluídos que entram no caixa.
  const [lancClinica] = await inserir('lancamentos', [{
    tipo: 'entrada', status: 'realizado', descricao: 'Troca de refil', categoria: 'servico', valor: Number(P.caro.refil.valor),
    vencimento: servicos[7].data, data_pagamento: servicos[7].data, forma_pagamento: 'boleto', parcela: 1, parcelas: 1,
    origem: 'agendamento', cliente_id: clinica.id, agendamento_id: servicos[7].id, criado_por: AUTOR,
  }])
  await sb.from('agendamentos').update({ lancamento_id: lancClinica.id }).eq('id', servicos[7].id)

  return { clientes: clientes.length, equipamentos: equipamentos.length, atividades: atividades.length,
    oportunidades: oportunidades.length, servicos: servicos.length + 2, funil: funil.nome }
}

// ---- execução --------------------------------------------------------------
const unidadeId = await garantirUnidade()
await garantirLogin(unidadeId)
const apagados = await apagarCarteira(sb, unidadeId)
if (apagados) console.log(`carteira anterior apagada (${apagados} registros)`)
const P = await escolherProdutos()
unidadeDaCarteira = unidadeId
const feito = await montarCarteira(unidadeId, P)

console.log(`unidade "${UNIDADE_DEMO}" pronta:`, feito)
console.log(`acesso salvo em ${path.relative(process.cwd(), ARQUIVO_ACESSO)} (fora do git)`)
