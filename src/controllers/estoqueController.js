import { formatAgendaDate } from '../utils/agendaDateTime.js';
import { sequelize } from '../config/db.js';
import { getEntradaEstoqueModel } from '../models/EntradaEstoque.js';
import { getEntradaEstoqueItemModel } from '../models/EntradaEstoqueItem.js';
import { getMovimentacaoEstoqueModel } from '../models/MovimentacaoEstoque.js';
import { getProdutoModel } from '../models/Produto.js';
import { getFornecedorModel } from '../models/Fornecedor.js';
import { getMotivoMovimentacaoModel } from '../models/MotivoMovimentacao.js';
import { getInventarioProtocoloModel } from '../models/InventarioProtocolo.js';
import { Op } from 'sequelize';
import bcrypt from 'bcryptjs';
import { getUserModel } from '../models/User.js';
import { getPerfilAcessoModel } from '../models/PerfilAcesso.js';
import { getDespesaModel } from '../models/Despesa.js';
import { getAgendamentoModel } from '../models/Agendamento.js';

// List all stock entries
const listEntradas = async (req, res) => {
  try {
    const entradas = await getEntradaEstoqueModel().findAll({
      order: [['data_entrada', 'DESC'], ['createdAt', 'DESC']]
    });
    res.json(entradas);
  } catch (error) {
    res.status(500).json({ detail: error.message });
  }
};

// Get details of a single stock entry
const getEntradaDetail = async (req, res) => {
  try {
    const { id } = req.params;
    const entrada = await getEntradaEstoqueModel().findByPk(id);
    if (!entrada) {
      return res.status(404).json({ detail: 'Entrada de estoque não encontrada.' });
    }
    const itens = await getEntradaEstoqueItemModel().findAll({
      where: { entrada_estoque_id: id }
    });
    const despesas = await getDespesaModel().findAll({
      where: { entrada_estoque_id: id, deletado: 'N' }
    });
    res.json({
      ...entrada.toJSON(),
      itens,
      despesas
    });
  } catch (error) {
    res.status(500).json({ detail: error.message });
  }
};

// Register a new stock entry
function notaDuplicada({ numero_nota, serie_nota }) {
  return {
    code: 'NOTA_DUPLICADA',
    detail: `Duplicidade detectada. A nota fiscal nº ${numero_nota.trim()}, série ${serie_nota.trim()}, já foi cadastrada para este fornecedor.`
  };
}

function notaQuery(fornecedor_id, fornecedor_nome, numero_nota, serie_nota) {
  // Include legacy entries that recorded only the supplier name.
  return {
    numero_nota: numero_nota.trim(),
    serie_nota: serie_nota.trim(),
    [Op.or]: [
      { fornecedor_id },
      {
        fornecedor_id: null,
        [Op.and]: sequelize.where(
          sequelize.fn('LOWER', sequelize.fn('TRIM', sequelize.col('fornecedor_nome'))),
          sequelize.fn('LOWER', fornecedor_nome)
        )
      }
    ]
  };
}

export async function verificarNota(req, res) {
  const { fornecedor_id, numero_nota, serie_nota } = req.body;
  if (![fornecedor_id, numero_nota, serie_nota].every(v => typeof v === 'string' && v.trim())) {
    return res.status(400).json({ detail: 'Informe fornecedor, número e série.' });
  }
  try {
    const fornecedor = await getFornecedorModel().findOne({
      where: { id: fornecedor_id, deletado: 'N' }
    });
    if (!fornecedor) return res.status(400).json({ detail: 'Fornecedor inválido.' });
    const nota = await getEntradaEstoqueModel().findOne({
      attributes: ['id'],
      where: notaQuery(fornecedor_id, fornecedor.nome_razosocial.trim(), numero_nota, serie_nota)
    });
    res.json({ duplicada: Boolean(nota) });
  } catch {
    res.status(500).json({ detail: 'Não foi possível verificar a nota.' });
  }
}

export async function produtosEntrada(req, res) {
  try {
    const produtos = await getProdutoModel().findAll({
      attributes: ['id', 'nome', 'quantidade_estoque', 'quantidade_por_unidade', 'unidade_medida', 'unidade_medida_insumo'],
      where: { deletado: 'N' },
      order: [['nome', 'ASC']]
    });
    res.json(produtos);
  } catch {
    res.status(500).json({ detail: 'Não foi possível consultar os produtos.' });
  }
}

export async function ultimoCustoEntrada(req, res) {
  try {
    const item = await getEntradaEstoqueItemModel().findOne({
      attributes: ['valor_custo'],
      where: { produto_id: req.params.id },
      order: [['createdAt', 'DESC'], ['id', 'DESC']]
    });
    res.json({ custo: item?.valor_custo ?? null });
  } catch {
    res.status(500).json({ detail: 'Não foi possível consultar o último custo.' });
  }
}

const registrarEntrada = async (req, res) => {
  const transaction = await sequelize.transaction();
  try {
    const { 
      fornecedor_id, 
      data_emissao,
      numero_nota, 
      serie_nota, 
      observacoes, 
      itens,
      natureza_operacao = 'compra_prazo',
      gerar_financeiro = true,
      qtd_parcelas = 1,
      vencimento_primeira_parcela,
      categoria_despesa = 'Suprimentos'
    } = req.body;

    if (typeof fornecedor_id !== 'string' || !fornecedor_id.trim() || !Array.isArray(itens) || itens.length === 0) {
      await transaction.rollback();
      return res.status(400).json({ detail: 'Os campos Fornecedor e Itens são obrigatórios.' });
    }

    if (typeof numero_nota !== 'string' || !numero_nota.trim() || numero_nota.trim().length > 100) {
      await transaction.rollback();
      return res.status(400).json({ detail: 'O campo Número da Nota (NF) é obrigatório.' });
    }

    if (typeof serie_nota !== 'string' || !serie_nota.trim() || serie_nota.trim().length > 50) {
      await transaction.rollback();
      return res.status(400).json({ detail: 'O campo Série da Nota Fiscal é obrigatório.' });
    }

    const fornecedor = await getFornecedorModel().findOne({
      where: { id: fornecedor_id, deletado: 'N' },
      lock: transaction.LOCK.UPDATE,
      transaction
    });
    const fornecedor_nome = fornecedor?.nome_razosocial.trim();
    if (!fornecedor_nome) {
      await transaction.rollback();
      return res.status(400).json({ detail: 'Selecione um fornecedor cadastrado e ativo.' });
    }

    const existingDuplicate = await getEntradaEstoqueModel().findOne({
      where: notaQuery(fornecedor_id, fornecedor_nome, numero_nota, serie_nota),
      transaction
    });
    if (existingDuplicate) {
      await transaction.rollback();
      return res.status(400).json(notaDuplicada(req.body));
    }

    const aPrazo = natureza_operacao === 'compra_prazo';
    if (typeof gerar_financeiro !== 'boolean') {
      await transaction.rollback();
      return res.status(400).json({ detail: 'Informe se a entrada deve gerar lançamento financeiro.' });
    }
    const financeiro = (aPrazo || natureza_operacao === 'compra_vista') && gerar_financeiro === true;
    const numParcelas = aPrazo && financeiro ? Number(qtd_parcelas) : 1;
    const dataValida = valor => typeof valor === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(valor)
      && Number.isFinite(Date.parse(valor)) && new Date(valor).toISOString().slice(0, 10) === valor;
    if (!dataValida(data_emissao)) {
      await transaction.rollback();
      return res.status(400).json({ detail: 'Informe uma data de emissão válida para a nota fiscal.' });
    }
    if (aPrazo && financeiro && vencimento_primeira_parcela && !dataValida(vencimento_primeira_parcela)) {
      await transaction.rollback();
      return res.status(400).json({ detail: 'Data de vencimento inválida.' });
    }
    if (!Number.isSafeInteger(numParcelas) || numParcelas < 1 || numParcelas > 12) {
      await transaction.rollback();
      return res.status(400).json({ detail: 'Informe de 1 a 12 parcelas.' });
    }
    if (itens.some(item => typeof item?.produto_id !== 'string' || !item.produto_id)) {
      await transaction.rollback();
      return res.status(400).json({ detail: 'Informe o produto de cada item.' });
    }

    // Todas as notas bloqueiam produtos na mesma ordem, mesmo com linhas em ordem inversa.
    const produtos = await getProdutoModel().findAll({
      where: { id: { [Op.in]: [...new Set(itens.map(i => i.produto_id))] } },
      order: [['id', 'ASC']], transaction, lock: transaction.LOCK.UPDATE
    });
    const porId = new Map(produtos.map(p => [p.id, p]));
    let totalCentavos = 0;
    const processedItens = [];

    // A data de entrada e o horário de registro vêm do mesmo instante no servidor.
    const criado_em = new Date();
    const data_entrada = formatAgendaDate(criado_em);
    if (data_emissao > data_entrada) {
      await transaction.rollback();
      return res.status(400).json({ detail: 'A data de emissão da NF não pode ser posterior à data atual.' });
    }
    const entrada = await getEntradaEstoqueModel().create({
      fornecedor_id,
      fornecedor_nome,
      data_emissao,
      data_entrada,
      criado_em,
      numero_nota: numero_nota.trim(),
      serie_nota: serie_nota.trim(),
      observacoes: observacoes || '',
      valor_total: 0, // Will update below
      natureza_operacao,
      gerar_financeiro: financeiro,
      condicao_pagamento: aPrazo ? 'aprazo' : 'avista',
      qtd_parcelas: numParcelas,
      usuario_id: req.user ? req.user.id : null,
      usuario_nome: req.user ? req.user.name : null
    }, { transaction });

    for (const item of itens) {
      const { produto_id, quantidade, valor_custo } = item;

      if (!produto_id || quantidade === undefined || valor_custo === undefined) {
        await transaction.rollback(); 
        return res.status(400).json({ detail: 'Dados de item incompletos. Informe Produto, Quantidade e Custo.' });
      }

      const qte = Number(Number(quantidade).toFixed(3));
      const custo = Number(Number(valor_custo).toFixed(2));
      // Multiplicar milésimos por centavos antes de arredondar evita perder meio centavo.
      const produtoEscalado = Math.round(qte * 1000) * Math.round(custo * 100);
      const centavos = Math.round(produtoEscalado / 1000);
      const subtotal = centavos / 100;
      if (![quantidade, valor_custo].every(v => ['number', 'string'].includes(typeof v) && String(v).trim())
          || qte !== Number(quantidade) || custo !== Number(valor_custo) || qte <= 0 || custo < 0
          || !Number.isSafeInteger(produtoEscalado) || !Number.isSafeInteger(totalCentavos + centavos)) {
        await transaction.rollback();
        return res.status(400).json({ detail: 'Quantidade ou custo inválido.' });
      }
      totalCentavos += centavos;

      const product = porId.get(produto_id);
      if (!product || product.deletado === 'S') {
        await transaction.rollback();
        return res.status(404).json({ detail: `Produto ID ${produto_id} não encontrado ou inativo.` });
      }

      const qtyPerUnit = Number(product.quantidade_por_unidade || 0);
      const qteReal = qtyPerUnit > 0 ? Number((qte * qtyPerUnit).toFixed(3)) : qte;

      if (qteReal <= 0 || !Number.isFinite(qteReal)) {
        await transaction.rollback();
        return res.status(400).json({ detail: 'A quantidade convertida deve movimentar o estoque. Confira a quantidade por unidade.' });
      }
      const qtdAnterior = product.quantidade_estoque || 0;
      const qtdAtual = Number((qtdAnterior + qteReal).toFixed(3));

      // Update product quantity, unit cost, and supplier name
      await product.update({
        quantidade_estoque: qtdAtual,
        custo_unitario: custo,
        fornecedor: fornecedor_nome,
        fornecedor_id
      }, { transaction });

      // Save item details
      const itemRecord = await getEntradaEstoqueItemModel().create({
        entrada_estoque_id: entrada.id,
        produto_id,
        produto_nome: product.nome,
        quantidade: qte,
        valor_custo: custo,
        subtotal
      }, { transaction });

      processedItens.push(itemRecord);

      // Log the movement for traceability
      await getMovimentacaoEstoqueModel().create({
        produto_id,
        produto_nome: product.nome,
        tipo: 'entrada',
        quantidade: qteReal,
        quantidade_anterior: qtdAnterior,
        quantidade_atual: qtdAtual,
        valor_unitario: custo,
        motivo: `Entrada de mercadoria (${natureza_operacao}) - NF: ${numero_nota.trim()} (Série: ${serie_nota.trim()})`,
        referencia_id: entrada.id,
        usuario_id: req.user ? req.user.id : null,
        usuario_nome: req.user ? req.user.name : null
      }, { transaction });
    }

    const valorTotal = totalCentavos / 100;
    await entrada.update({ valor_total: valorTotal }, { transaction });

    // Financial entry logic conditioned by Natureza da Operação
    const shouldCreateExpenses = financeiro && valorTotal > 0;
    if (shouldCreateExpenses && numParcelas > totalCentavos) {
      await transaction.rollback();
      return res.status(400).json({ detail: 'Reduza o número de parcelas para que cada uma tenha pelo menos um centavo.' });
    }
    const createdDespesas = [];

    if (shouldCreateExpenses) {
      const category = categoria_despesa || 'Suprimentos';
      const docNum = numero_nota.trim();
      const supplier = fornecedor_nome.trim();

      if (natureza_operacao === 'compra_vista') {
        const despesa = await getDespesaModel().create({
          descricao: `Compra de Produtos - NF ${docNum} (À Vista)`,
          valor: valorTotal,
          tipo: 'variavel',
          categoria: category,
          data_documento: data_emissao,
          data_vencimento: data_entrada,
          data_pagamento: data_entrada,
          pago: true,
          status: 'Pago',
          numero_documento: docNum,
          fornecedor: supplier,
          baixado_por: req.user ? req.user.name : 'Sistema',
          baixado_em: new Date(),
          observacoes: `Lançamento automático via Entrada de Estoque (NF ${docNum})`,
          entrada_estoque_id: entrada.id
        }, { transaction });
        createdDespesas.push(despesa);
      } else if (natureza_operacao === 'compra_prazo') {
        const baseCentavos = Math.floor(totalCentavos / numParcelas);
        const resto = totalCentavos % numParcelas;

        const baseVencimentoStr = vencimento_primeira_parcela && vencimento_primeira_parcela.trim() 
          ? vencimento_primeira_parcela.trim() 
          : data_entrada;

        for (let i = 0; i < numParcelas; i++) {
          const valParcela = (baseCentavos + (i === 0 ? resto : 0)) / 100;

          let dueDateStr = baseVencimentoStr;
          if (i > 0) {
            const [y, m, d] = baseVencimentoStr.split('-').map(Number);
            if (y && m && d) {
              const ultimoDia = new Date(Date.UTC(y, m + i, 0)).getUTCDate();
              const dt = new Date(Date.UTC(y, m - 1 + i, Math.min(d, ultimoDia)));
              dueDateStr = dt.toISOString().split('T')[0];
            }
          }

          const desc = numParcelas > 1 
            ? `Compra de Produtos - NF ${docNum} (${i + 1}/${numParcelas})` 
            : `Compra de Produtos - NF ${docNum}`;

          const numDoc = numParcelas > 1 ? `${docNum}-${i + 1}` : docNum;

          const despesa = await getDespesaModel().create({
            descricao: desc,
            valor: valParcela,
            tipo: 'variavel',
            categoria: category,
            data_documento: data_emissao,
            data_vencimento: dueDateStr,
            pago: false,
            status: 'Aberto',
            numero_documento: numDoc,
            fornecedor: supplier,
            observacoes: `Lançamento automático via Entrada de Estoque (NF ${docNum})`,
            entrada_estoque_id: entrada.id
          }, { transaction });
          createdDespesas.push(despesa);
        }
      }
    }

    await transaction.commit();

    res.status(201).json({
      ok: true,
      entrada: {
        ...entrada.toJSON(),
        itens: processedItens,
        despesas: createdDespesas
      }
    });
  } catch (error) {
    await transaction.rollback();
    if (error.parent?.constraint === 'unique_supplier_invoice_series' ||
        error.message?.includes('UNIQUE constraint failed: entradas_estoque.fornecedor_id, entradas_estoque.numero_nota, entradas_estoque.serie_nota')) {
      return res.status(400).json(notaDuplicada(req.body));
    }
    res.status(500).json({ detail: error.message });
  }
};

// Register physical inventory / adjustment 
const registrarAjusteInventario = async (req, res) => {
  const transaction = await sequelize.transaction();
  try {
    const { produto_id, quantidade_contada, observacoes } = req.body;

    if (!produto_id || quantidade_contada === undefined) {
      await transaction.rollback();
      return res.status(400).json({ detail: 'Produto e quantidade contada são obrigatórios.' });
    }

    const product = await getProdutoModel().findByPk(produto_id, { transaction });
    if (!product || product.deletado === 'S') {
      await transaction.rollback();
      return res.status(404).json({ detail: 'Produto não encontrado ou inativo.' });
    }

    const qtdAnterior = product.quantidade_estoque || 0;
    const qtdAtual = Number(Number(quantidade_contada).toFixed(3));
    const diferenca = Number((qtdAtual - qtdAnterior).toFixed(3));

    await product.update({
      quantidade_estoque: qtdAtual
    }, { transaction });

    // Log the adjustment movement for full traceability
    const movement = await getMovimentacaoEstoqueModel().create({
      produto_id,
      produto_nome: product.nome,
      tipo: 'ajuste',
      quantidade: diferenca,
      quantidade_anterior: qtdAnterior,
      quantidade_atual: qtdAtual,
      valor_unitario: (product.custo_unitario || 0) / (Number(product.quantidade_por_unidade) > 0 ? Number(product.quantidade_por_unidade) : 1),
      motivo: observacoes || `Ajuste de Inventário (Diferença de ${diferenca > 0 ? '+' : ''}${diferenca})`,
      usuario_id: req.user ? req.user.id : null,
      usuario_nome: req.user ? req.user.name : null
    }, { transaction });

    await transaction.commit();

    res.json({
      ok: true,
      diferenca,
      produto: product,
      movimentacao: movement
    });
  } catch (error) {
    await transaction.rollback();
    res.status(500).json({ detail: error.message });
  }
};

// Register manual movement (saida_manual, perda, consumo_interno, ajuste_positivo, ajuste_negativo, transferencia)
const registrarMovimentacao = async (req, res) => {
  const transaction = await sequelize.transaction();
  try {
    const { produto_id, tipo, quantidade, motivo_id, observacao } = req.body;

    if (!produto_id || !tipo || quantidade === undefined || Number(quantidade) <= 0) {
      await transaction.rollback();
      return res.status(400).json({ detail: 'Produto, tipo da movimentação e quantidade válida são obrigatórios.' });
    }

    if (!motivo_id) {
      await transaction.rollback();
      return res.status(400).json({ detail: 'O motivo operacional da movimentação é obrigatório.' });
    }

    const product = await getProdutoModel().findByPk(produto_id, { transaction });
    if (!product || product.deletado === 'S') {
      await transaction.rollback();
      return res.status(404).json({ detail: 'Produto não encontrado ou inativo.' });
    }

    // Load custom motive from database (mandatory)
    const Motivo = getMotivoMovimentacaoModel();
    const dbMotivo = await Motivo.findByPk(motivo_id, { transaction });
    if (!dbMotivo) {
      await transaction.rollback();
      return res.status(404).json({ detail: 'Motivo operacional de movimentação não encontrado ou inativo.' });
    }
    const motivoNome = dbMotivo.nome;

    const qtdAnterior = product.quantidade_estoque || 0;
    let qtyChange = Number(Number(quantidade).toFixed(3));
    let dbTipo = 'ajuste'; // default

    // Determine type behaviour
    const isReduction = ['saida_manual', 'perda', 'consumo_interno', 'ajuste_negativo', 'transferencia'].includes(tipo);

    if (isReduction) {
      qtyChange = -qtyChange;
      if (tipo === 'saida_manual' || tipo === 'transferencia') {
        dbTipo = 'saida';
      } else {
        dbTipo = 'ajuste';
      }
    } else {
      dbTipo = 'ajuste';
    }

    const qtdAtual = Number((qtdAnterior + qtyChange).toFixed(3));

    // Block negative stock if configuration is disabled
    const { getConfiguracaoSistemaModel } = await import('../models/ConfiguracaoSistema.js');
    const systemConfig = await getConfiguracaoSistemaModel().findOne({ transaction });
    const permitirEstoqueNegativo = systemConfig ? !!systemConfig.permitir_estoque_negativo : false;

    if (qtdAtual < 0 && !permitirEstoqueNegativo) {
      await transaction.rollback();
      return res.status(400).json({ detail: `Quantidade insuficiente em estoque. Saldo atual: ${qtdAnterior}` });
    }

    await product.update({
      quantidade_estoque: qtdAtual
    }, { transaction });

    // Format final motivo log
    const displayType = {
      saida_manual: 'Saída Manual',
      perda: 'Perda',
      consumo_interno: 'Consumo Interno',
      ajuste_positivo: 'Ajuste Positivo',
      ajuste_negativo: 'Ajuste Negativo',
      transferencia: 'Transferência'
    }[tipo] || tipo;

    const motivoLogParts = [];
    motivoLogParts.push(displayType);
    if (motivoNome) motivoLogParts.push(motivoNome);
    if (observacao && observacao.trim()) motivoLogParts.push(observacao.trim());
    const motivoLog = motivoLogParts.join(' - ');

    const movement = await getMovimentacaoEstoqueModel().create({
      produto_id,
      produto_nome: product.nome,
      tipo: dbTipo,
      quantidade: qtyChange,
      quantidade_anterior: qtdAnterior,
      quantidade_atual: qtdAtual,
      valor_unitario: product.custo_unitario || 0,
      motivo: motivoLog,
      usuario_id: req.user ? req.user.id : null,
      usuario_nome: req.user ? req.user.name : null
    }, { transaction });

    await transaction.commit();

    res.json({
      ok: true,
      produto: product,
      movimentacao: movement
    });
  } catch (error) {
    await transaction.rollback();
    res.status(500).json({ detail: error.message });
  }
};

// Register physical inventory in batch (Assisted Inventory)
const registrarInventarioAssistido = async (req, res) => {
  const transaction = await sequelize.transaction();
  try {
    const { itens, observacao } = req.body;

    if (!itens || !Array.isArray(itens) || itens.length === 0) {
      await transaction.rollback();
      return res.status(400).json({ detail: 'Nenhum item informado para inventariar.' });
    }

    const year = new Date().getFullYear();
    const prefix = `INV-${year}-`;
    
    // Find the latest protocol number for current year
    const Inventario = getInventarioProtocoloModel();
    const latest = await Inventario.findOne({
      where: {
        numero_protocolo: {
          [Op.like]: `${prefix}%`
        }
      },
      order: [['numero_protocolo', 'DESC']],
      transaction
    });

    let nextSeq = 1;
    if (latest) {
      const parts = latest.numero_protocolo.split('-');
      const seqPart = parseInt(parts[2], 10);
      if (!isNaN(seqPart)) {
        nextSeq = seqPart + 1;
      }
    }
    const numero_protocolo = `${prefix}${String(nextSeq).padStart(5, '0')}`;

    let qtdConferida = 0;
    let qtdDivergencias = 0;
    let valorDivergencia = 0;

    const protocolo = await Inventario.create({
      numero_protocolo,
      data_conferenca: new Date(),
      usuario_id: req.user ? req.user.id : 'system',
      usuario_nome: req.user ? req.user.name : 'Sistema',
      qtd_conferida: 0,
      qtd_divergencias: 0,
      valor_divergencia: 0,
      observacao: observacao || ''
    }, { transaction });

    for (const item of itens) {
      const { produto_id, quantidade_contada } = item;
      if (!produto_id || quantidade_contada === undefined) {
        continue;
      }

      const product = await getProdutoModel().findByPk(produto_id, { transaction });
      if (!product || product.deletado === 'S') {
        continue;
      }

      qtdConferida++;
      const qtdAnterior = product.quantidade_estoque || 0;
      const qtdAtual = Number(Number(quantidade_contada).toFixed(3));
      const diferenca = Number((qtdAtual - qtdAnterior).toFixed(3));
      const custo = (product.custo_unitario || 0) / (Number(product.quantidade_por_unidade) > 0 ? Number(product.quantidade_por_unidade) : 1);

      if (diferenca !== 0) {
        qtdDivergencias++;
        valorDivergencia += Math.abs(diferenca * custo);

        // Update product stock
        await product.update({
          quantidade_estoque: qtdAtual
        }, { transaction });

        // Log the adjustment movement for full traceability
        await getMovimentacaoEstoqueModel().create({
          produto_id,
          produto_nome: product.nome,
          tipo: 'ajuste',
          quantidade: diferenca,
          quantidade_anterior: qtdAnterior,
          quantidade_atual: qtdAtual,
          valor_unitario: custo,
          motivo: `Ajuste de Inventário (Protocolo ${numero_protocolo})`,
          referencia_id: protocolo.id,
          usuario_id: req.user ? req.user.id : null,
          usuario_nome: req.user ? req.user.name : null
        }, { transaction });
      }
    }

    // Update protocol stats
    await protocolo.update({
      qtd_conferida: qtdConferida,
      qtd_divergencias: qtdDivergencias,
      valor_divergencia: Number(valorDivergencia.toFixed(2))
    }, { transaction });

    await transaction.commit();

    res.json({
      ok: true,
      protocolo: {
        ...protocolo.toJSON()
      }
    });
  } catch (error) {
    await transaction.rollback();
    res.status(500).json({ detail: error.message });
  }
};

// List all physical inventory protocols
const listProtocolos = async (req, res) => {
  try {
    const Inventario = getInventarioProtocoloModel();
    const list = await Inventario.findAll({
      order: [['createdAt', 'DESC']]
    });
    res.json(list);
  } catch (error) {
    res.status(500).json({ detail: error.message });
  }
};

// List all stock movements (traceability history)
const listMovimentacoes = async (req, res) => {
  try {
    const { produto_id } = req.query;
    const where = {};
    if (produto_id) {
      where.produto_id = produto_id;
    }
    const movements = await getMovimentacaoEstoqueModel().findAll({
      where,
      ...(!produto_id && req.query.limite === '10' ? { limit: 10 } : {}),
      order: [['createdAt', 'DESC']]
    });

    const { getVendaDiretaModel } = await import('../models/VendaDireta.js');
    const { Op } = await import('sequelize');
    const vendaIds = [...new Set(movements.filter(m => m.referencia_id).map(m => m.referencia_id))];
    const agendamentoIds = [...new Set(movements
      .filter(m => m.referencia_id && (m.motivo || '').startsWith('Consumo de insumos - Agendamento:'))
      .map(m => m.referencia_id))];

    let vendasMap = new Map();
    if (vendaIds.length > 0) {
      const vendas = await getVendaDiretaModel().findAll({
        attributes: ['id', 'numero_venda'],
        where: { id: { [Op.in]: vendaIds } }
      });
      vendasMap = new Map(vendas.map(v => [v.id, v]));
    }

    let agendamentosMap = new Map();
    if (agendamentoIds.length > 0) {
      const agendamentos = await getAgendamentoModel().findAll({
        attributes: ['id', 'numero'],
        where: { id: { [Op.in]: agendamentoIds } }
      });
      agendamentosMap = new Map(agendamentos.map(ag => [ag.id, ag]));
    }

    const formattedMovements = movements.map(m => {
      const movementData = m.toJSON();
      let motivoFormatado = m.motivo || '';

      if (m.referencia_id && vendasMap.has(m.referencia_id)) {
        const v = vendasMap.get(m.referencia_id);
        if (m.tipo === 'saida') {
          motivoFormatado = `Saída Venda - Código: ${String(v.numero_venda || '').padStart(6, '0')} | V`;
        }
      } else if (m.referencia_id && agendamentosMap.has(m.referencia_id)) {
        const ag = agendamentosMap.get(m.referencia_id);
        const identificacaoServico = ag.numero != null ? `${String(ag.numero).padStart(6, '0')} | S` : 'Serviço sem número';
        motivoFormatado = `Consumo de insumos - Serviço: ${identificacaoServico}`;
      } else if (motivoFormatado.startsWith('Venda Direta - Código:')) {
        const uuid = motivoFormatado.replace('Venda Direta - Código:', '').trim();
        const shortId = uuid.length > 8 ? uuid.substring(0, 8) : uuid;
        motivoFormatado = `Saída Venda - Código: ${shortId} | V`;
      }

      movementData.motivo = motivoFormatado;
      return movementData;
    });

    res.json(formattedMovements);
  } catch (error) {
    res.status(500).json({ detail: error.message });
  }
};

const autorizarZeragemEstoque = async (req, res) => {
  const { email, password } = req.body;
  if (!email || !password) {
    return res.status(400).json({ detail: "Email e senha são obrigatórios" });
  }

  try {
    const user = await getUserModel().findOne({ 
      where: { 
        email: email.toLowerCase().trim(), 
        deletado: 'N' 
      } 
    });

    if (!user || !(await bcrypt.compare(password, user.password_hash)) || !user.ativo) {
      return res.status(400).json({ detail: "Usuário ou senha incorretos" });
    }

    // Verificar se o usuário supervisor possui permissão estoque.zerar ou é admin
    let temPermissao = user.role === 'admin';
    if (!temPermissao && user.perfil_acesso_id) {
      const perfil = await getPerfilAcessoModel().findByPk(user.perfil_acesso_id);
      if (perfil && (perfil.permissoes?.['estoque.zerar'] === true || perfil.permissoes?.acoes?.['estoque.zerar'] === true)) {
        temPermissao = true;
      }
    }

    if (!temPermissao) {
      return res.status(403).json({ detail: "Este usuário não possui permissão para autorizar a zeragem." });
    }

    res.json({ success: true, supervisor: user.name });
  } catch (error) {
    res.status(500).json({ detail: error.message });
  }
};

export {
  getEntradaDetail, listEntradas, listMovimentacoes, registrarAjusteInventario, registrarEntrada, registrarMovimentacao, registrarInventarioAssistido, listProtocolos, autorizarZeragemEstoque
};
