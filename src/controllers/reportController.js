import { AGENDA_TIME_ZONE, buildAgendaPeriodRange } from '../utils/agendaDateTime.js';
import { ordemClientes } from '../utils/clienteUtils.js';
import { allocateCardFees, calculateCardFee } from '../services/reportCardFees.js';
import { buildDre, validDrePeriod } from '../services/dre.js';
import { Op } from 'sequelize';
import { sequelize } from '../config/db.js';
import { getColaboradorModel } from '../models/Colaborador.js';
import { getAgendamentoModel } from '../models/Agendamento.js';
import { getClienteModel } from '../models/Cliente.js';
import { getVendaDiretaModel } from '../models/VendaDireta.js';
import { getOutrasReceitasModel } from '../models/OutrasReceitas.js';
import { getProdutoModel } from '../models/Produto.js';
import { getPagamentoModel } from '../models/Pagamento.js';
import { getCategoriaModel } from '../models/Categoria.js';
import { getDespesaModel } from '../models/Despesa.js';
import { getTaxaCartaoModel } from '../models/TaxaCartao.js';
import { getServicoModel } from '../models/Servico.js';
import { getConfiguracaoSistemaModel } from '../models/ConfiguracaoSistema.js';
import { getColaboradorComissaoServicoModel } from '../models/ColaboradorComissaoServico.js';

const agendaPeriod = (first, last) => {
  const { start, endExclusive } = buildAgendaPeriodRange(first, last);
  return { [Op.gte]: start, [Op.lt]: endExclusive };
};
const agendaFormatter = new Intl.DateTimeFormat('en-CA', {
  timeZone: AGENDA_TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit'
});
const toAgendaDate = value => value ? agendaFormatter.format(new Date(value)) : '';

const normalizeName = (name) => {
  if (!name) return '';
  return name
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim()
    .replace(/\s+/g, ' ');
};

const getFriendlyPaymentLabel = (method, ratesByMethod) => {
  if (!method) return 'N/A';

  const rate = ratesByMethod.get(method);
  if (rate) {
    if (rate.descricao?.trim()) return rate.descricao.trim();
    const cardType = rate.tipo_cartao || (method === 'cartao_credito' ? 'credito' : method === 'cartao_debito' ? 'debito' : null);
    const type = cardType === 'credito' ? 'Crédito' : 'Débito';
    return `${type} ${rate.bandeira?.trim() || ''}`.trim();
  }

  const normalized = method.toLowerCase();
  const standardLabels = {
    dinheiro: 'Dinheiro',
    pix: 'PIX',
    cartao_credito: 'Cartão de Crédito',
    cartao_debito: 'Cartão de Débito',
    credito: 'Cartão de Crédito',
    debito: 'Cartão de Débito',
    credito_cliente: 'Crédito de Cliente',
    saldo: 'Saldo de Crédito',
    vale: 'Vale',
    transferencia: 'Transferência Bancária',
    outros: 'Outros'
  };

  if (standardLabels[normalized]) return standardLabels[normalized];
  if (normalized.startsWith('credito_')) return 'Cartão de Crédito';
  if (normalized.startsWith('debito_')) return 'Cartão de Débito';
  return method.charAt(0).toUpperCase() + method.slice(1).replace(/_/g, ' ');
};

const getQuantidadeCustoEstoque = (produto, quantidade = produto?.quantidade_estoque) => {
  const qtd = Number(quantidade || 0);
  const qtdPorUnidade = Number(produto?.quantidade_por_unidade || 0);
  return qtdPorUnidade > 0 ? qtd / qtdPorUnidade : qtd;
};

const isCardPayment = (p, ratesList) => {
  return (p.cartao_tipo != null) || ratesList.some(r => r.forma_pagamento === p.forma_pagamento);
};

const calculatePaymentFee = (p, rates) => {
  if (p.cartao_taxa_valor !== null && p.cartao_taxa_valor !== undefined) {
    return {
      taxa_valor: Number(p.cartao_taxa_valor),
      taxa_percentual: p.cartao_taxa_percentual !== null && p.cartao_taxa_percentual !== undefined ? Number(p.cartao_taxa_percentual) : null
    };
  }

  // Fallback calculation for legacy payments or missing metadata
  const rate = rates.find(r => r.forma_pagamento === p.forma_pagamento);
  if (rate) {
    const tipo = rate.tipo_cartao || (p.forma_pagamento === 'cartao_credito' ? 'credito' : p.forma_pagamento === 'cartao_debito' ? 'debito' : null);
    let percentual = 0;
    if (tipo === 'credito') {
      const selectedParcela = Math.min(12, Math.max(1, parseInt(p.cartao_parcelas) || 1));
      const taxaField = `taxa_${selectedParcela}x`;
      percentual = rate[taxaField] !== undefined && rate[taxaField] !== null ? Number(rate[taxaField]) : Number(rate.percentual || 0);
    } else {
      percentual = Number(rate.percentual || 0);
    }
    const taxa_valor = calculateCardFee(p.valor, percentual);
    return {
      taxa_valor,
      taxa_percentual: percentual
    };
  }

  // If no rate is configured, fall back to defaults
  const tipo = p.cartao_tipo || (p.forma_pagamento === 'cartao_credito' ? 'credito' : p.forma_pagamento === 'cartao_debito' ? 'debito' : null);
  const percentual = tipo === 'credito' ? 2.5 : 1.5;
  const taxa_valor = calculateCardFee(p.valor, percentual);
  return {
    taxa_valor,
    taxa_percentual: percentual
  };
};

const dashboard = async (req, res) => {
  try {
    const { data_inicio, data_fim, colaborador_id } = req.query;

    const colaboradores = await getColaboradorModel().findAll({
      attributes: ['id', 'nome', 'ativo'],
      where: { deletado: 'N' },
      order: [['nome', 'ASC']]
    });

    let colabId = null;
    if (colaborador_id === 'todos') {
      colabId = null;
    } else if (colaborador_id) {
      colabId = colaborador_id;
    }

    // Total de clientes sempre reflete o total geral do sistema (independente do filtro de colaborador)
    const totalClientes = await getClienteModel().count({ where: { deletado: 'N' } });

    const totalColaboradores = colaboradores.filter(c => c.ativo).length;
    
    const now = new Date();
    const todayStr = now.toISOString().split('T')[0];
    const todayStart = `${todayStr}T00:00:00`;
    const todayEnd = `${todayStr}T23:59:59`;
    
    const mesPrefix = todayStr.substring(0, 7); // YYYY-MM
    const [year, month] = mesPrefix.split('-').map(Number);
    const lastDay = new Date(year, month, 0).getDate();
    let dataInicioMes = data_inicio ? `${data_inicio}T00:00:00` : `${mesPrefix}-01T00:00:00`;
    let dataFimMes = data_fim ? `${data_fim}T23:59:59` : `${mesPrefix}-${String(lastDay).padStart(2, '0')}T23:59:59`;
    
    // For agendamentos_hoje / no período
    const periodo = {
      data_hora: { [Op.between]: [data_inicio ? dataInicioMes : todayStart, data_fim ? dataFimMes : todayEnd] },
      deletado: 'N',
      status: { [Op.ne]: 'cancelado' }
    };
    let agHoje;
    if (colabId) {
      const agendamentos = await getAgendamentoModel().findAll({ attributes: ['itens'], where: periodo });
      agHoje = agendamentos.filter(ag => {
        let itens = [];
        try { itens = typeof ag.itens === 'string' ? JSON.parse(ag.itens) : ag.itens; } catch(e) {}
        return Array.isArray(itens) && itens.some(item => item.colaborador_id === colabId || item.auxiliar_id === colabId);
      }).length;
    } else {
      agHoje = await getAgendamentoModel().count({ where: periodo });
    }
    const concluidosAgs = await getAgendamentoModel().findAll({
      attributes: ['id', 'itens', 'valor_pago', 'valor_total'],
      where: {
        status: 'concluido',
        data_hora: { [Op.between]: [dataInicioMes, dataFimMes] },
        deletado: 'N'
      }
    });

    const isAdmin = req.user && (req.user.role === 'admin' || req.user.perfil?.permissoes?.['dashboard.faturamento'] === true);
    let faturamentoMes = 0;

    if (isAdmin) {
      const receitaServicos = concluidosAgs.reduce((acc, a) => acc + (a.valor_pago || a.valor_total || 0), 0);

      const vendas = await getVendaDiretaModel().findAll({
        attributes: ['valor_pago', 'valor_total'],
        where: {
          status: 'pago',
          data_venda: { [Op.between]: [dataInicioMes, dataFimMes] },
          deletado: 'N'
        }
      });
      const receitaVendas = vendas.reduce((acc, v) => acc + (v.valor_pago || v.valor_total || 0), 0);

      const inicioMesDate = dataInicioMes.split('T')[0];
      const fimMesDate = dataFimMes.split('T')[0];
      const oReceitas = await getOutrasReceitasModel().findAll({
        attributes: ['valor'],
        where: {
          deletado: 'N',
          [Op.or]: [
            { data_vencimento: { [Op.between]: [inicioMesDate, fimMesDate] } },
            { data_recebimento: { [Op.between]: [inicioMesDate, fimMesDate] } }
          ]
        }
      });
      const outrasReceitas = oReceitas.reduce((acc, r) => acc + (r.valor || 0), 0);

      faturamentoMes = receitaServicos + receitaVendas + outrasReceitas;
    }

    let filteredConcluidos = concluidosAgs;
    if (colabId) {
      filteredConcluidos = concluidosAgs.filter(ag => {
        let itens = [];
        try { itens = typeof ag.itens === 'string' ? JSON.parse(ag.itens) : ag.itens; } catch(e) {}
        return Array.isArray(itens) && itens.some(item => item.colaborador_id === colabId || item.auxiliar_id === colabId);
      });
    }
    const concluidos = filteredConcluidos.length;
    
    const ticketMedio = concluidos ? (faturamentoMes / concluidos) : 0;
    const estoqueBaixo = await getProdutoModel().count({
      where: {
        ativo: true,
        quantidade_estoque: { [Op.lte]: sequelize.col('estoque_minimo') }
      }
    });
    
    const servicosContagem = {};
    filteredConcluidos.forEach(ag => {
      let itens = [];
      try {
        itens = typeof ag.itens === 'string' ? JSON.parse(ag.itens) : ag.itens;
      } catch (e) {
        itens = ag.itens || [];
      }
      if (Array.isArray(itens)) {
        itens.forEach(item => {
          if (!colabId || item.colaborador_id === colabId || item.auxiliar_id === colabId) {
            if (!servicosContagem[item.nome]) {
              servicosContagem[item.nome] = { nome: item.nome, qtd: 0, total: 0 };
            }
            servicosContagem[item.nome].qtd += 1;
            servicosContagem[item.nome].total += (item.valor || 0);
          }
        });
      }
    });
    const topServicos = Object.values(servicosContagem)
      .sort((a, b) => b.qtd - a.qtd)
      .slice(0, 5);

    // Get all scheduled/confirmed appointments in the period
    const agendadosAgs = await getAgendamentoModel().findAll({
      attributes: ['id', 'itens'],
      where: {
        status: { [Op.in]: ['agendado', 'confirmado'] },
        data_hora: { [Op.between]: [dataInicioMes, dataFimMes] },
        deletado: 'N'
      }
    });

    let filteredAgendados = agendadosAgs;
    if (colabId) {
      filteredAgendados = agendadosAgs.filter(ag => {
        let itens = [];
        try { itens = typeof ag.itens === 'string' ? JSON.parse(ag.itens) : ag.itens; } catch(e) {}
        return Array.isArray(itens) && itens.some(item => item.colaborador_id === colabId || item.auxiliar_id === colabId);
      });
    }

    const agendadosContagem = {};
    filteredAgendados.forEach(ag => {
      let itens = [];
      try {
        itens = typeof ag.itens === 'string' ? JSON.parse(ag.itens) : ag.itens;
      } catch (e) {
        itens = ag.itens || [];
      }
      if (Array.isArray(itens)) {
        itens.forEach(item => {
          if (!colabId || item.colaborador_id === colabId || item.auxiliar_id === colabId) {
            if (!agendadosContagem[item.nome]) {
              agendadosContagem[item.nome] = { nome: item.nome, qtd: 0, total: 0 };
            }
            agendadosContagem[item.nome].qtd += 1;
            agendadosContagem[item.nome].total += (item.valor || 0);
          }
        });
      }
    });

    const servicosAgendadosResumo = Object.values(agendadosContagem)
      .sort((a, b) => b.qtd - a.qtd);

    const totalServicosAgendados = servicosAgendadosResumo.reduce((acc, s) => acc + s.qtd, 0);

    res.json({
      total_clientes: totalClientes,
      total_colaboradores: totalColaboradores,
      agendamentos_hoje: agHoje,
      faturamento_mes: isAdmin ? faturamentoMes : 0,
      ticket_medio: isAdmin ? ticketMedio : 0,
      atendimentos_mes: concluidos,
      estoque_baixo: estoqueBaixo,
      top_servicos: topServicos,
      servicos_agendados: servicosAgendadosResumo,
      total_servicos_agendados: totalServicosAgendados,
      colaboradores: colaboradores.map(c => ({ id: c.id, nome: c.nome }))
    });
  } catch (error) {
    res.status(500).json({ detail: error.message });
  }
};

const dashboardDetail = async (req, res) => {
  const { metric, data_inicio, data_fim, service_name, colaborador_id } = req.query;
    const now = new Date();
    const todayStr = now.toISOString().split('T')[0];
    const mesPrefix = todayStr.substring(0, 7);
    const [year, month] = mesPrefix.split('-').map(Number);
    const lastDay = new Date(year, month, 0).getDate();
    
    let dataInicioMes = data_inicio ? `${data_inicio}T00:00:00` : `${mesPrefix}-01T00:00:00`;
    let dataFimMes = data_fim ? `${data_fim}T23:59:59` : `${mesPrefix}-${String(lastDay).padStart(2, '0')}T23:59:59`;
    
    try {
      const isAdmin = req.user && (req.user.role === 'admin' || req.user.perfil?.permissoes?.['dashboard.faturamento'] === true);

      const colaboradores = await getColaboradorModel().findAll({ where: { deletado: 'N' } });

      let userMappedColabId = null;
      if (req.user) {
        if (req.user.colaborador_id) {
          userMappedColabId = req.user.colaborador_id;
        } else if (req.user.role === 'funcionario') {
          const normalizedUserName = normalizeName(req.user.name);
          const colab = colaboradores.find(c => normalizeName(c.nome) === normalizedUserName);
          if (colab) {
            userMappedColabId = colab.id;
          }
        }
      }

      let colabId = null;
      if (colaborador_id === 'todos') {
        colabId = null;
      } else if (colaborador_id) {
        colabId = colaborador_id;
      }

    if (metric === 'faturamento') {
      if (!isAdmin) {
        return res.status(403).json({ detail: 'Acesso negado' });
      }

      // Resolve payment keys such as "credito_a7a8b201" to their configured description.
      const paymentRates = await getTaxaCartaoModel().findAll();
      const ratesByMethod = new Map(paymentRates.map(rate => [rate.forma_pagamento, rate]));
      const formatPaymentMethods = (methods, fallback) => {
        const forms = [...new Set(methods.filter(Boolean))];
        return forms.length > 0
          ? forms.map(method => getFriendlyPaymentLabel(method, ratesByMethod)).join(' / ')
          : getFriendlyPaymentLabel(fallback, ratesByMethod);
      };

      // Load completed appointments
      const ags = await getAgendamentoModel().findAll({
        where: {
          status: 'concluido',
          data_hora: { [Op.between]: [dataInicioMes, dataFimMes] },
          deletado: 'N'
        },
        order: [['data_hora', 'DESC']]
      });

      // Load paid sales
      const vendas = await getVendaDiretaModel().findAll({
        where: {
          status: 'pago',
          data_venda: { [Op.between]: [dataInicioMes, dataFimMes] },
          deletado: 'N'
        },
        order: [['data_venda', 'DESC']]
      });

      // Load other revenues
      const inicioMesDate = dataInicioMes.split('T')[0];
      const fimMesDate = dataFimMes.split('T')[0];
      const oReceitas = await getOutrasReceitasModel().findAll({
        where: {
          deletado: 'N',
          [Op.or]: [
            { data_vencimento: { [Op.between]: [inicioMesDate, fimMesDate] } },
            { data_recebimento: { [Op.between]: [inicioMesDate, fimMesDate] } }
          ]
        }
      });

      // Fetch associated payments to resolve split payment methods
      const agendamentoIds = ags.map(a => a.id).filter(Boolean);
      const vendaIds = vendas.map(v => v.id).filter(Boolean);

      const orClauses = [];
      if (agendamentoIds.length > 0) {
        orClauses.push({ agendamento_id: { [Op.in]: agendamentoIds } });
      }
      if (vendaIds.length > 0) {
        orClauses.push({ venda_direta_id: { [Op.in]: vendaIds } });
      }

      let payments = [];
      if (orClauses.length > 0) {
        payments = await getPagamentoModel().findAll({
          where: {
            deletado: 'N',
            [Op.or]: orClauses
          }
        });
      }

      const agPaymentsMap = {};
      const vdPaymentsMap = {};

      payments.forEach(p => {
        if (p.agendamento_id) {
          if (!agPaymentsMap[p.agendamento_id]) agPaymentsMap[p.agendamento_id] = [];
          agPaymentsMap[p.agendamento_id].push(p);
        }
        if (p.venda_direta_id) {
          if (!vdPaymentsMap[p.venda_direta_id]) vdPaymentsMap[p.venda_direta_id] = [];
          vdPaymentsMap[p.venda_direta_id].push(p);
        }
      });

      const details = [];

      // Map services
      ags.forEach(ag => {
        let itemsStr = '-';
        let parsed = [];
        try {
          parsed = typeof ag.itens === 'string' ? JSON.parse(ag.itens) : ag.itens;
        } catch (e) {
          parsed = ag.itens || [];
        }
        if (Array.isArray(parsed) && parsed.length > 0) {
          itemsStr = parsed.map(item => item.nome).join(', ');
        }

        const agPayments = agPaymentsMap[ag.id] || [];
        const formaPagamento = formatPaymentMethods(agPayments.map(p => p.forma_pagamento), ag.forma_pagamento);

        details.push({
          id: ag.id,
          numero: ag.numero ? `${String(ag.numero).padStart(6, '0')} | S` : '-',
          cliente: ag.cliente_nome || 'Consumidor',
          itens: itemsStr,
          valor: ag.valor_pago || ag.valor_total || 0,
          data_hora: ag.data_hora,
          forma_pagamento: formaPagamento,
          tipo: 'servico'
        });
      });

      // Map product sales
      vendas.forEach(v => {
        const vdPayments = vdPaymentsMap[v.id] || [];
        const formaPagamento = formatPaymentMethods(vdPayments.map(p => p.forma_pagamento), v.forma_pagamento);

        details.push({
          id: v.id,
          numero: v.numero_venda ? `${String(v.numero_venda).padStart(6, '0')} | V` : '-',
          cliente: v.cliente_nome || 'Consumidor',
          itens: v.produto_nome || '-',
          valor: v.valor_pago || v.valor_total || 0,
          data_hora: v.data_venda,
          forma_pagamento: formaPagamento,
          tipo: 'venda'
        });
      });

      // Map other revenues
      oReceitas.forEach(r => {
        details.push({
          id: r.id,
          numero: r.numero_documento || '-',
          cliente: r.cliente || 'Outros',
          itens: r.descricao || 'Outra Receita',
          valor: r.valor || 0,
          data_hora: r.data_recebimento || r.data_vencimento || r.data_documento || '',
          forma_pagamento: getFriendlyPaymentLabel(r.forma_pagamento, ratesByMethod),
          tipo: 'outro'
        });
      });

      // Sort details by date/time descending
      details.sort((a, b) => new Date(b.data_hora) - new Date(a.data_hora));

      return res.json({ details });
    }

    if (metric === 'agendamentos' || metric === 'atendimentos' || metric === 'ticket_medio') {
      const where = {
        data_hora: { [Op.between]: [dataInicioMes, dataFimMes] },
        deletado: 'N'
      };

      if (metric === 'atendimentos' || metric === 'ticket_medio') {
        where.status = 'concluido';
      } else {
        where.status = { [Op.ne]: 'cancelado' };
      }

      const ags = await getAgendamentoModel().findAll({
        where,
        order: [['data_hora', 'DESC']]
      });

      if (colabId) {
        const filtered = ags.filter(ag => {
          let itens = [];
          try { itens = typeof ag.itens === 'string' ? JSON.parse(ag.itens) : ag.itens; } catch(e) {}
          return Array.isArray(itens) && itens.some(item => item.colaborador_id === colabId || item.auxiliar_id === colabId);
        });
        return res.json({ details: filtered });
      }

      return res.json({ details: ags });
    }

    if (metric === 'clientes') {
      const clientes = await getClienteModel().findAll({
        where: { deletado: 'N' },
        order: ordemClientes
      });

      if (colabId) {
        const colabAgs = await getAgendamentoModel().findAll({
          attributes: ['itens', 'cliente_nome'],
          where: { deletado: 'N' }
        });
        const clientNames = new Set();
        colabAgs.forEach(ag => {
          let itens = [];
          try { itens = typeof ag.itens === 'string' ? JSON.parse(ag.itens) : ag.itens; } catch(e) {}
          if (Array.isArray(itens) && itens.some(item => item.colaborador_id === colabId || item.auxiliar_id === colabId)) {
            if (ag.cliente_nome) clientNames.add(ag.cliente_nome.toLowerCase().trim());
          }
        });
        const filteredClientes = clientes.filter(c => c.nome && clientNames.has(c.nome.toLowerCase().trim()));
        return res.json({ details: filteredClientes });
      }

      return res.json({ details: clientes });
    }

    if (metric === 'estoque') {
      const produtos = await getProdutoModel().findAll({
        where: {
          ativo: true,
          quantidade_estoque: { [Op.lte]: sequelize.col('estoque_minimo') }
        },
        order: [['nome', 'ASC']]
      });
      return res.json({ details: produtos });
    }

    if (metric === 'top_servico') {
      const ags = await getAgendamentoModel().findAll({
        where: {
          status: 'concluido',
          data_hora: { [Op.between]: [dataInicioMes, dataFimMes] },
          deletado: 'N'
        },
        order: [['data_hora', 'DESC']]
      });

      const details = [];
      ags.forEach(ag => {
        let itens = [];
        try {
          itens = typeof ag.itens === 'string' ? JSON.parse(ag.itens) : ag.itens;
        } catch (e) {
          itens = ag.itens || [];
        }
        if (Array.isArray(itens)) {
          itens.forEach(item => {
            if (item.nome === service_name) {
              if (!colabId || item.colaborador_id === colabId || item.auxiliar_id === colabId) {
                details.push({
                  id: `${ag.id}-${item.servico_id}`,
                  agendamento_id: ag.id,
                  numero: ag.numero,
                  data_hora: ag.data_hora,
                  cliente_nome: ag.cliente_nome || 'Consumidor',
                  servico_nome: item.nome,
                  valor: item.valor,
                  status: ag.status
                });
              }
            }
          });
        }
      });

      return res.json({ details });
    }

    if (metric === 'servicos_agendados') {
      const ags = await getAgendamentoModel().findAll({
        attributes: ['id', 'itens'],
        where: {
          status: { [Op.in]: ['agendado', 'confirmado'] },
          data_hora: { [Op.between]: [dataInicioMes, dataFimMes] },
          deletado: 'N'
        }
      });

      let filtered = ags;
      if (colabId) {
        filtered = ags.filter(ag => {
          let itens = [];
          try { itens = typeof ag.itens === 'string' ? JSON.parse(ag.itens) : ag.itens; } catch(e) {}
          return Array.isArray(itens) && itens.some(item => item.colaborador_id === colabId || item.auxiliar_id === colabId);
        });
      }

      const contagem = {};
      filtered.forEach(ag => {
        let itens = [];
        try {
          itens = typeof ag.itens === 'string' ? JSON.parse(ag.itens) : ag.itens;
        } catch (e) {
          itens = ag.itens || [];
        }
        if (Array.isArray(itens)) {
          itens.forEach(item => {
            if (!colabId || item.colaborador_id === colabId || item.auxiliar_id === colabId) {
              if (!contagem[item.nome]) {
                contagem[item.nome] = { nome: item.nome, qtd: 0, total: 0 };
              }
              contagem[item.nome].qtd += 1;
              contagem[item.nome].total += (item.valor || 0);
            }
          });
        }
      });

      const details = Object.values(contagem).sort((a, b) => b.qtd - a.qtd);
      return res.json({ details });
    }

    if (metric === 'servicos_agendados_detalhe') {
      const ags = await getAgendamentoModel().findAll({
        where: {
          status: { [Op.in]: ['agendado', 'confirmado'] },
          data_hora: { [Op.between]: [dataInicioMes, dataFimMes] },
          deletado: 'N'
        },
        order: [['data_hora', 'ASC']]
      });

      const details = [];
      ags.forEach(ag => {
        let itens = [];
        try {
          itens = typeof ag.itens === 'string' ? JSON.parse(ag.itens) : ag.itens;
        } catch (e) {
          itens = ag.itens || [];
        }
        if (Array.isArray(itens)) {
          itens.forEach(item => {
            if (item.nome === service_name) {
              if (!colabId || item.colaborador_id === colabId || item.auxiliar_id === colabId) {
                const colab = colaboradores.find(c => c.id === item.colaborador_id);
                const colabNome = colab ? colab.nome : '—';
                details.push({
                  id: `${ag.id}-${item.servico_id}`,
                  agendamento_id: ag.id,
                  numero: ag.numero,
                  data_hora: ag.data_hora,
                  cliente_nome: ag.cliente_nome || 'Consumidor',
                  servico_nome: item.nome,
                  colaborador_nome: colabNome,
                  valor: item.valor || 0,
                  status: ag.status
                });
              }
            }
          });
        }
      });

      // Sort details chronologically ascending (data crescente, horário crescente)
      details.sort((a, b) => new Date(a.data_hora) - new Date(b.data_hora));

      return res.json({ details });
    }

    return res.status(400).json({ detail: 'Métrica inválida' });
  } catch (error) {
    res.status(500).json({ detail: error.message });
  }
};


const relatorioDre = async (req, res) => {
  const { data_inicio, data_fim, categoria, status = 'todos' } = req.query;
  if (!validDrePeriod(data_inicio, data_fim)) {
    return res.status(400).json({ detail: 'Informe um período válido (AAAA-MM-DD), com início anterior ou igual ao fim.' });
  }
  if (!['todos', 'pago', 'pendente', 'vencido'].includes(status)) {
    return res.status(400).json({ detail: 'Situação financeira inválida para o DRE.' });
  }
  try {
    const period = agendaPeriod(data_inicio, data_fim);
    const active = { deletado: 'N' };
    // Document date is the available competence proxy; payment date must not
    // recognize the same expense again in a later month.
    const financialPeriod = { ...active, [Op.or]: [
      { data_documento: { [Op.between]: [data_inicio, `${data_fim}T23:59:59.999`] } },
      { [Op.and]: [
        { [Op.or]: [{ data_documento: '' }, { data_documento: null }] },
        { data_vencimento: { [Op.between]: [data_inicio, `${data_fim}T23:59:59.999`] } }
      ] }
    ] };
    const [agendamentos, vendas, despesas, receitas, produtos, servicos, colaboradores, categorias, taxas, comissoes, config] = await Promise.all([
      getAgendamentoModel().findAll({ where: { ...active, status: 'concluido', data_hora: period } }),
      getVendaDiretaModel().findAll({ where: { ...active, status: 'pago', data_venda: period } }),
      getDespesaModel().findAll({ where: financialPeriod }),
      getOutrasReceitasModel().findAll({ where: financialPeriod }),
      // Deleted catalog entries can still be referenced by historical sales.
      getProdutoModel().findAll(), getServicoModel().findAll(), getColaboradorModel().findAll(),
      getCategoriaModel().findAll(), getTaxaCartaoModel().findAll(),
      getColaboradorComissaoServicoModel().findAll(), getConfiguracaoSistemaModel().findOne()
    ]);
    const agIds = agendamentos.map(row => row.id), saleIds = vendas.map(row => row.id);
    const pagamentos = agIds.length || saleIds.length ? await getPagamentoModel().findAll({ where: {
      ...active, [Op.or]: [{ agendamento_id: { [Op.in]: agIds } }, { venda_direta_id: { [Op.in]: saleIds } }]
    } }) : [];
    return res.json(buildDre({ agendamentos, vendas, despesas, receitas, produtos, servicos, colaboradores,
      categorias, taxas, comissoes, config, pagamentos, data_inicio, data_fim, categoria, status }));
  } catch (error) {
    console.error('DRE ERROR:', error.message, error.stack);
    return res.status(500).json({ detail: 'Não foi possível gerar o DRE.' });
  }
};

const relatorioCaixa = async (req, res) => {
  const { data_inicio, data_fim, colaborador_id, recebido_por_id, forma_pagamento, origem, cliente_id, status } = req.query;
  try {
    if (!data_inicio || !data_fim || data_inicio > data_fim) return res.status(400).json({ detail: 'Informe um período válido.' });
    const period = agendaPeriod(data_inicio, data_fim);
    const [agendamentosNoPeriodo, vendasNoPeriodo] = await Promise.all([
      getAgendamentoModel().findAll({ attributes: ['id'], where: { data_hora: period, deletado: 'N' } }),
      getVendaDiretaModel().findAll({ attributes: ['id'], where: { data_venda: period, deletado: 'N' } })
    ]);
    const agendamentoIds = agendamentosNoPeriodo.map(a => a.id);
    const vendaDiretaIds = vendasNoPeriodo.map(v => v.id);
    const paymentConditions = [];
    if (agendamentoIds.length) paymentConditions.push({ agendamento_id: { [Op.in]: agendamentoIds } });
    if (vendaDiretaIds.length) paymentConditions.push({ venda_direta_id: { [Op.in]: vendaDiretaIds } });
    paymentConditions.push({ agendamento_id: null, venda_direta_id: null, data_hora: period });
    const pagsAg = await getPagamentoModel().findAll({
      where: { deletado: 'N', [Op.or]: paymentConditions },
      order: [['data_hora', 'ASC']]
    });

    const allAgendamentoIds = [...new Set(pagsAg.map(p => p.agendamento_id).filter(Boolean))];
    const allVendaDiretaIds = [...new Set(pagsAg.map(p => p.venda_direta_id).filter(Boolean))];

    const agendamentos = allAgendamentoIds.length > 0 
      ? await getAgendamentoModel().findAll({ where: { id: { [Op.in]: allAgendamentoIds }, deletado: 'N' } })
      : [];
      
    const vendas = allVendaDiretaIds.length > 0
      ? await getVendaDiretaModel().findAll({ where: { id: { [Op.in]: allVendaDiretaIds }, deletado: 'N' } })
      : [];

    const agMap = new Map(agendamentos.map(a => [a.id, a]));
    const vMap = new Map(vendas.map(v => [v.id, v]));
    
    // Fetch all active colaboradores to resolve names for agendamentos/vendas
    const colaboradores = await getColaboradorModel().findAll({ where: { deletado: 'N' } });
    const colabMap = new Map(colaboradores.map(c => [c.id, c.nome]));
    
    const usuariosRecebimentoMap = new Map();
    pagsAg.forEach(p => {
      if (p.recebido_por_id) usuariosRecebimentoMap.set(p.recebido_por_id, { id: p.recebido_por_id, nome: p.recebido_por_nome || 'Usuário sem nome' });
    });
    const usuarios_recebimento = [...usuariosRecebimentoMap.values()].sort((a, b) => a.nome.localeCompare(b.nome, 'pt-BR'));
    if (pagsAg.some(p => !p.recebido_por_id)) usuarios_recebimento.unshift({ id: 'nao_identificado', nome: 'Não identificado (histórico)' });

    const getOperationStatus = p => {
      if (p.agendamento_id) return agMap.get(p.agendamento_id)?.status;
      if (p.venda_direta_id) {
        const saleStatus = vMap.get(p.venda_direta_id)?.status;
        return saleStatus === 'pago' ? 'concluido' : saleStatus;
      }
      return null;
    };
    const getOperationOrigin = p => p.agendamento_id ? 'servico' : p.venda_direta_id ? 'venda' : 'outro';
    const matchesProfessional = p => {
      if (!colaborador_id || colaborador_id === 'todos') return true;
      if (p.agendamento_id) {
        const ag = agMap.get(p.agendamento_id);
        if (!ag) return false;
        let itens = [];
        try { itens = typeof ag.itens === 'string' ? JSON.parse(ag.itens) : ag.itens; } catch (e) { itens = ag.itens || []; }
        return Array.isArray(itens) && itens.some(item => item.colaborador_id === colaborador_id || item.auxiliar_id === colaborador_id);
      }
      if (p.venda_direta_id) return vMap.get(p.venda_direta_id)?.colaborador_id === colaborador_id;
      return false;
    };
    let filteredPags = pagsAg.filter(p => {
      if (recebido_por_id === 'nao_identificado' && p.recebido_por_id) return false;
      if (recebido_por_id && recebido_por_id !== 'todos' && recebido_por_id !== 'nao_identificado' && p.recebido_por_id !== recebido_por_id) return false;
      if (forma_pagamento && forma_pagamento !== 'todos') {
        if (forma_pagamento === 'cartao_credito' && p.forma_pagamento !== 'cartao_credito' && p.cartao_tipo !== 'credito') return false;
        else if (forma_pagamento === 'cartao_debito' && p.forma_pagamento !== 'cartao_debito' && p.cartao_tipo !== 'debito') return false;
        else if (!['cartao_credito', 'cartao_debito'].includes(forma_pagamento) && p.forma_pagamento !== forma_pagamento) return false;
      }
      if (origem && origem !== 'todos' && getOperationOrigin(p) !== origem) return false;
      if (cliente_id && cliente_id !== 'todos') {
        const operation = p.agendamento_id ? agMap.get(p.agendamento_id) : p.venda_direta_id ? vMap.get(p.venda_direta_id) : null;
        if (operation?.cliente_id !== cliente_id) return false;
      }
      if (status && status !== 'todos' && getOperationStatus(p) !== status) return false;
      return matchesProfessional(p);
    });

    const totais = { dinheiro: 0, pix: 0, cartao_credito: 0, cartao_debito: 0, vale: 0, credito_cliente: 0, geral: 0, troco: 0, bruto: 0 };
    filteredPags.forEach(p => {
      const pValor = Number(p.valor || 0);
      const pTroco = Number(p.troco || 0);
      const pRecebido = Number(p.valor_recebido || 0);

      totais.geral += pValor;
      totais.troco += pTroco;
      totais.bruto += pRecebido;

      if (p.forma_pagamento === 'cartao_credito' || p.cartao_tipo === 'credito') {
        totais.cartao_credito += pValor;
      } else if (p.forma_pagamento === 'cartao_debito' || p.cartao_tipo === 'debito') {
        totais.cartao_debito += pValor;
      } else if (totais.hasOwnProperty(p.forma_pagamento)) {
        totais[p.forma_pagamento] += pValor;
      }
    });

    // Rounding to avoid float precision issues
    totais.geral = Number(totais.geral.toFixed(2));
    totais.troco = Number(totais.troco.toFixed(2));
    totais.bruto = Number(totais.bruto.toFixed(2));
    totais.dinheiro = Number(totais.dinheiro.toFixed(2));
    totais.pix = Number(totais.pix.toFixed(2));
    totais.cartao_credito = Number(totais.cartao_credito.toFixed(2));
    totais.cartao_debito = Number(totais.cartao_debito.toFixed(2));
    totais.vale = Number(totais.vale.toFixed(2));
    totais.credito_cliente = Number(totais.credito_cliente.toFixed(2));

    const pagamentosDetalhes = filteredPags.map(p => {
      let numero = '-';
      let cliente = 'Consumidor';
      let itens = '-';
      let tipo = 'outro';
      let profissional = '-';
      let usuario_recebimento = p.recebido_por_nome || 'Não identificado';
      let valor_total_operacao = 0;
      let status_operacao = '-';
      let data_hora = p.data_hora;
      
      if (p.agendamento_id) {
        const ag = agMap.get(p.agendamento_id);
        if (ag) {
          numero = ag.numero ? `${String(ag.numero).padStart(6, '0')} | S` : '-';
          cliente = ag.cliente_nome || 'Consumidor';
          tipo = 'servico';
          valor_total_operacao = ag.valor_total || 0;
          status_operacao = ag.status || '-';
          data_hora = ag.data_hora;
          
          let parsedItens = [];
          try {
            parsedItens = typeof ag.itens === 'string' ? JSON.parse(ag.itens) : ag.itens;
          } catch (e) {
            parsedItens = ag.itens || [];
          }
          if (Array.isArray(parsedItens) && parsedItens.length > 0) {
            itens = parsedItens.map(item => item.nome).join(', ');
          }

          // Resolve professionals involved in service items or from ag.profissionais
          const profNamesSet = new Set();
          if (ag.profissionais) {
            let parsedProfs = [];
            try {
              parsedProfs = typeof ag.profissionais === 'string' ? JSON.parse(ag.profissionais) : ag.profissionais;
            } catch (e) {}
            if (Array.isArray(parsedProfs)) {
              parsedProfs.forEach(pr => { if (pr.nome) profNamesSet.add(pr.nome); });
            }
          }
          if (profNamesSet.size === 0 && Array.isArray(parsedItens)) {
            parsedItens.forEach(item => {
              if (item.colaborador_id && colabMap.has(item.colaborador_id)) profNamesSet.add(colabMap.get(item.colaborador_id));
              if (item.auxiliar_id && colabMap.has(item.auxiliar_id)) profNamesSet.add(colabMap.get(item.auxiliar_id));
            });
          }
          profissional = [...profNamesSet].join(', ') || '-';
        }
      } else if (p.venda_direta_id) {
        const v = vMap.get(p.venda_direta_id);
        if (v) {
          numero = v.numero_venda ? `${String(v.numero_venda).padStart(6, '0')} | V` : '-';
          cliente = v.cliente_nome || 'Consumidor';
          itens = v.produto_nome || '-';
          tipo = 'venda';
          valor_total_operacao = v.valor_total || 0;
          status_operacao = v.status || '-';
          data_hora = v.data_venda;
          profissional = v.colaborador_nome || (v.colaborador_id && colabMap.get(v.colaborador_id)) || '-';
        }
      }

      return {
        id: p.id,
        usuario_recebimento_id: p.recebido_por_id || 'nao_identificado',
        numero,
        cliente,
        cliente_id: p.agendamento_id ? agMap.get(p.agendamento_id)?.cliente_id : p.venda_direta_id ? vMap.get(p.venda_direta_id)?.cliente_id : null,
        itens,
        valor: p.valor,
        valor_recebido: p.valor_recebido,
        troco: p.troco,
        data_hora,
        data_pagamento: p.data_hora,
        forma_pagamento: p.forma_pagamento,
        cartao_tipo: p.cartao_tipo || (p.forma_pagamento === 'cartao_credito' ? 'credito' : p.forma_pagamento === 'cartao_debito' ? 'debito' : null),
        tipo,
        profissional,
        usuario_recebimento,
        valor_total_operacao,
        status_operacao
      };
    });

    // O período e a data principal seguem a operação; a data de lançamento do pagamento é retornada à parte.
    pagamentosDetalhes.sort((a, b) => new Date(a.data_hora) - new Date(b.data_hora));

    res.json({
      data_inicio,
      data_fim,
      totais,
      total_pagamentos: filteredPags.length,
      usuarios_recebimento,
      pagamentos: pagamentosDetalhes
    });
  } catch (error) {
    res.status(500).json({ detail: error.message });
  }
};

const relatorioProdutos = async (req, res) => {
  const {
    data_inicio,
    data_fim,
    colaborador_id,
    produto_id,
    categoria,
    forma_pagamento,
    cliente_id,
    status,
    page = 1,
    limit = 50,
    search = '',
    sort_field = 'data_venda',
    sort_direction = 'desc'
  } = req.query;

  try {
    const where = { deletado: 'N' };
    if (data_inicio && data_fim) {
      where.data_venda = agendaPeriod(data_inicio, data_fim);
    }

    if (colaborador_id && colaborador_id !== 'todos') {
      where.colaborador_id = colaborador_id;
    }

    if (produto_id && produto_id !== 'todos') {
      where.produto_id = produto_id;
    }

    if (cliente_id && cliente_id !== 'todos') {
      where.cliente_id = cliente_id;
    }

    if (status && status !== 'todos') {
      where.status = status;
    }

    // Buscamos todas as vendas diretas no período/filtros básicos
    const vendas = await getVendaDiretaModel().findAll({ where, order: [['data_venda', 'DESC']] });

    // Precisamos buscar os produtos para filtrar por categoria e obter custo unitário
    const produtosIds = [...new Set(vendas.map(v => v.produto_id))];
    const produtosList = await getProdutoModel().findAll({
      where: {
        id: { [Op.in]: produtosIds }
      }
    });
    const produtosMap = new Map(produtosList.map(p => [p.id, p]));

    // Precisamos buscar os pagamentos associados a essas vendas
    const vendasIds = vendas.map(v => v.id);
    const pagamentosList = await getPagamentoModel().findAll({
      where: {
        venda_direta_id: { [Op.in]: vendasIds },
        deletado: 'N'
      }
    });

    // Agrupar pagamentos por venda_direta_id
    const pagamentosMap = new Map();
    pagamentosList.forEach(p => {
      if (!pagamentosMap.has(p.venda_direta_id)) {
        pagamentosMap.set(p.venda_direta_id, []);
      }
      pagamentosMap.get(p.venda_direta_id).push(p);
    });

    // Mapear cada venda direta com as informações adicionadas
    let mappedVendas = vendas.map(v => {
      const prod = produtosMap.get(v.produto_id);
      const categoriaProd = prod?.categoria || 'Nenhuma';
      const custoUnitario = prod?.custo_unitario || 0;
      
      const pags = pagamentosMap.get(v.id) || [];
      const formas = [...new Set(pags.map(p => p.forma_pagamento))];

      let custoTotal = 0;
      const itens = Array.isArray(v.itens) && v.itens.length > 0 ? v.itens : [];
      if (itens.length > 0) {
        for (const item of itens) {
          if (item.custo_unitario !== undefined && item.custo_unitario !== null) {
            custoTotal += Number(item.quantidade) * Number(item.custo_unitario);
          } else {
            const itemProd = produtosMap.get(item.produto_id);
            custoTotal += Number(item.quantidade) * (itemProd ? Number(itemProd.custo_unitario || 0) : 0);
          }
        }
      } else {
        custoTotal = v.quantidade * custoUnitario;
      }

      return {
        id: v.id,
        numero_venda: v.numero_venda,
        data_venda: v.data_venda,
        produto_id: v.produto_id,
        produto_nome: v.produto_nome,
        quantidade: v.quantidade,
        valor_unitario: v.quantidade > 0 ? (v.valor_total / v.quantidade) : 0,
        valor_total: v.valor_total,
        valor_pago: v.valor_pago,
        status: v.status,
        colaborador_id: v.colaborador_id,
        colaborador_nome: v.colaborador_nome || 'Nenhum',
        cliente_id: v.cliente_id,
        cliente_nome: v.cliente_nome || 'Consumidor',
        categoria: categoriaProd,
        custo_total: custoTotal,
        formas_pagamento: formas,
        pagamentos: pags
      };
    });

    // Filtrar por Categoria no JavaScript (caso seja passado e não seja 'todos')
    if (categoria && categoria !== 'todos') {
      mappedVendas = mappedVendas.filter(v => v.categoria.toLowerCase() === categoria.toLowerCase());
    }

    // Filtrar por Forma de Pagamento no JavaScript (caso seja passado e não seja 'todos')
    if (forma_pagamento && forma_pagamento !== 'todos') {
      mappedVendas = mappedVendas.filter(v => v.formas_pagamento.includes(forma_pagamento));
    }

    const normalizedSearch = String(search || '').trim().toLowerCase();
    if (normalizedSearch) {
      mappedVendas = mappedVendas.filter(v => {
        const numStr = v.numero_venda ? String(v.numero_venda).padStart(6, '0') : '';
        const formattedNum = v.numero_venda ? `${numStr} | V`.toLowerCase() : '';
        return (
          String(v.produto_nome || '').toLowerCase().includes(normalizedSearch) ||
          String(v.colaborador_nome || '').toLowerCase().includes(normalizedSearch) ||
          String(v.cliente_nome || '').toLowerCase().includes(normalizedSearch) ||
          String(v.categoria || '').toLowerCase().includes(normalizedSearch) ||
          numStr.includes(normalizedSearch) ||
          formattedNum.includes(normalizedSearch)
        );
      });
    }

    const sortField = String(sort_field || 'data_venda');
    const sortDirection = sort_direction === 'asc' ? 'asc' : 'desc';
    mappedVendas.sort((a, b) => {
      let valA = a[sortField];
      let valB = b[sortField];

      if (valA === undefined || valA === null) valA = '';
      if (valB === undefined || valB === null) valB = '';

      if (typeof valA === 'string') {
        valA = valA.toLowerCase();
        valB = String(valB).toLowerCase();
      }

      if (valA < valB) return sortDirection === 'asc' ? -1 : 1;
      if (valA > valB) return sortDirection === 'asc' ? 1 : -1;
      return 0;
    });

    // Totalizadores gerais
    let totalFaturamento = 0;
    let totalQuantidade = 0;
    let totalCusto = 0;
    let totalLucro = 0;

    const porColaborador = {};
    const porProduto = {};
    const porFormaPagamento = {};

    mappedVendas.forEach(v => {
      if (v.status === 'pago') {
        totalFaturamento += v.valor_total;
        totalQuantidade += v.quantidade;
        totalCusto += v.custo_total;

        // Por colaborador
        const colabName = v.colaborador_nome;
        porColaborador[colabName] = (porColaborador[colabName] || 0) + v.valor_total;

        // Por produto
        const prodName = v.produto_nome;
        porProduto[prodName] = (porProduto[prodName] || 0) + v.valor_total;
      }

      // Por forma de pagamento (distribuir o valor de cada pagamento se houver)
      if (v.pagamentos && v.pagamentos.length > 0) {
        v.pagamentos.forEach(p => {
          porFormaPagamento[p.forma_pagamento] = (porFormaPagamento[p.forma_pagamento] || 0) + p.valor;
        });
      }
    });

    totalLucro = totalFaturamento - totalCusto;

    const pageSize = Math.min(Math.max(parseInt(limit, 10) || 50, 1), 50);
    const totalRecords = mappedVendas.length;
    const totalPages = Math.max(1, Math.ceil(totalRecords / pageSize));
    const currentPage = Math.min(Math.max(parseInt(page, 10) || 1, 1), totalPages);
    const startIndex = (currentPage - 1) * pageSize;
    const paginatedVendas = mappedVendas.slice(startIndex, startIndex + pageSize);

    res.json({
      vendas: paginatedVendas,
      pagination: {
        page: currentPage,
        limit: pageSize,
        total: totalRecords,
        pages: totalPages
      },
      totais: {
        total_faturamento: totalFaturamento,
        total_quantidade: totalQuantidade,
        total_custo: totalCusto,
        total_lucro: totalLucro,
        por_colaborador: porColaborador,
        por_produto: porProduto,
        por_forma_pagamento: porFormaPagamento
      }
    });
  } catch (error) {
    res.status(500).json({ detail: error.message });
  }
};

const relatorioServicos = async (req, res) => {
  const { data_inicio, data_fim, colaborador_id, servico_id, forma_pagamento, cliente_id, status } = req.query;

  try {
    const where = { deletado: 'N' };
    if (data_inicio && data_fim) {
      where.data_hora = agendaPeriod(data_inicio, data_fim);
    }

    if (cliente_id && cliente_id !== 'todos') {
      where.cliente_id = cliente_id;
    }

    if (status && status !== 'todos') {
      where.status = status;
    } else {
      where.status = { [Op.ne]: 'cancelado' };
    }

    // Buscamos os agendamentos no período/filtros básicos
    const agendamentos = await getAgendamentoModel().findAll({ where, order: [['data_hora', 'DESC']] });

    // Colaboradores para mapear nomes
    const colaboradores = await getColaboradorModel().findAll({ where: { deletado: 'N' } });
    const colabMap = new Map(colaboradores.map(c => [c.id, c.nome]));

    // Pagamentos associados a estes agendamentos
    const agendsIds = agendamentos.map(a => a.id);
    const pagamentosList = await getPagamentoModel().findAll({
      where: {
        agendamento_id: { [Op.in]: agendsIds },
        deletado: 'N'
      }
    });

    const pagamentosMap = new Map();
    pagamentosList.forEach(p => {
      if (!pagamentosMap.has(p.agendamento_id)) {
        pagamentosMap.set(p.agendamento_id, []);
      }
      pagamentosMap.get(p.agendamento_id).push(p);
    });

    let mappedServicos = [];

    agendamentos.forEach(ag => {
      let itens = [];
      try {
        itens = typeof ag.itens === 'string' ? JSON.parse(ag.itens) : ag.itens;
      } catch (e) {
        itens = ag.itens || [];
      }

      const pags = pagamentosMap.get(ag.id) || [];
      const formas = [...new Set(pags.map(p => p.forma_pagamento))];

      if (Array.isArray(itens)) {
        itens.forEach(item => {
          mappedServicos.push({
            id: `${ag.id}-${item.servico_id}`,
            agendamento_id: ag.id,
            agendamento_numero: ag.numero,
            data_hora: ag.data_hora,
            cliente_id: ag.cliente_id,
            cliente_nome: ag.cliente_nome || 'Nenhum',
            servico_id: item.servico_id,
            servico_nome: item.nome,
            valor: item.valor,
            valor_original: item.valor_original !== undefined ? item.valor_original : item.valor,
            duracao: item.duracao || 0,
            colaborador_id: item.colaborador_id,
            colaborador_nome: colabMap.get(item.colaborador_id) || 'Nenhum',
            auxiliar_id: item.auxiliar_id,
            auxiliar_nome: colabMap.get(item.auxiliar_id) || '',
            status: ag.status,
            formas_pagamento: formas,
            pagamentos: pags
          });
        });
      }
    });

    // Filtros no JS
    if (colaborador_id && colaborador_id !== 'todos') {
      mappedServicos = mappedServicos.filter(s => s.colaborador_id === colaborador_id || s.auxiliar_id === colaborador_id);
    }

    if (servico_id && servico_id !== 'todos') {
      mappedServicos = mappedServicos.filter(s => s.servico_id === servico_id);
    }

    if (forma_pagamento && forma_pagamento !== 'todos') {
      mappedServicos = mappedServicos.filter(s => s.formas_pagamento.includes(forma_pagamento));
    }

    // Totalizadores gerais
    let totalFaturamento = 0;
    let totalQuantidade = 0;
    let totalDuracao = 0;

    const porColaborador = {};
    const porServico = {};
    const porFormaPagamento = {};

    mappedServicos.forEach(s => {
      if (s.status === 'concluido') {
        totalFaturamento += s.valor;
        totalQuantidade += 1;
        totalDuracao += s.duracao || 0;

        // Por colaborador
        const colabName = s.colaborador_nome;
        porColaborador[colabName] = (porColaborador[colabName] || 0) + s.valor;

        // Por serviço
        const servName = s.servico_nome;
        porServico[servName] = (porServico[servName] || 0) + s.valor;
      }

      // Por forma de pagamento (se existirem pagamentos, distribuímos proporcionalmente ou agrupamos)
      if (s.status === 'concluido' && s.formas_pagamento && s.formas_pagamento.length > 0) {
        s.formas_pagamento.forEach(forma => {
          porFormaPagamento[forma] = (porFormaPagamento[forma] || 0) + (s.valor / s.formas_pagamento.length);
        });
      }
    });

    res.json({
      servicos: mappedServicos,
      totais: {
        total_faturamento: totalFaturamento,
        total_quantidade: totalQuantidade,
        total_duracao: totalDuracao,
        por_colaborador: porColaborador,
        por_servico: porServico,
        por_forma_pagamento: porFormaPagamento
      }
    });
  } catch (error) {
    res.status(500).json({ detail: error.message });
  }
};

const relatorioComparativoDesempenho = async (req, res) => {
  const {
    atual_inicio,
    atual_fim,
    anterior_inicio,
    anterior_fim,
    tipo = 'todos',
    colaborador_id = 'todos',
    drilldown_tipo = '',
    drilldown_id = ''
  } = req.query;

  const validPeriod = (start, end) => validDrePeriod(start, end);
  if (!validPeriod(atual_inicio, atual_fim) || !validPeriod(anterior_inicio, anterior_fim)) {
    return res.status(400).json({ detail: 'Informe datas válidas para os períodos atual e anterior.' });
  }
  if (!['todos', 'servicos', 'produtos'].includes(tipo)) {
    return res.status(400).json({ detail: 'Tipo de operação inválido.' });
  }

  const makeRange = (start, end) => ({ start, end, where: agendaPeriod(start, end) });
  const ranges = {
    anterior: makeRange(anterior_inicio, anterior_fim),
    atual: makeRange(atual_inicio, atual_fim)
  };
  const wherePeriods = (column) => ({
    [Op.or]: Object.values(ranges).map(range => ({ [column]: range.where }))
  });

  const parseItems = (value) => {
    if (Array.isArray(value)) return value;
    if (typeof value === 'string') {
      try {
        const parsed = JSON.parse(value);
        return Array.isArray(parsed) ? parsed : [];
      } catch { return []; }
    }
    return [];
  };
  const isInside = (date, range) => date >= range.start && date <= range.end;
  const periodNamesFor = (date) => Object.entries(ranges)
    .filter(([, range]) => isInside(date, range))
    .map(([name]) => name);
  const normalizeFilter = (value) => String(value || '').trim().toLowerCase();
  const filteredType = (expected) => tipo === 'todos' || tipo === expected;

  try {
    const [agendamentos, vendas, servicos, produtos, colaboradores, categorias] = await Promise.all([
      getAgendamentoModel().findAll({ where: { deletado: 'N', ...wherePeriods('data_hora') } }),
      getVendaDiretaModel().findAll({ where: { deletado: 'N', ...wherePeriods('data_venda') } }),
      getServicoModel().findAll(),
      getProdutoModel().findAll(),
      getColaboradorModel().findAll({ where: { deletado: 'N' } }),
      getCategoriaModel().findAll()
    ]);

    const servicoMap = new Map(servicos.map(row => [String(row.id), row]));
    const produtoMap = new Map(produtos.map(row => [String(row.id), row]));
    const categoriaMap = new Map(categorias.map(row => [String(row.id), row.nome]));
    const colaboradorMap = new Map(colaboradores.map(row => [String(row.id), row.nome]));
    const periodData = Object.fromEntries(Object.keys(ranges).map(name => [name, {
      receita_servicos: 0,
      receita_produtos: 0,
      quantidade_total: 0,
      ticket_medio: 0,
      atendimentos_concluidos: 0,
      vendas_pagas: 0,
      conversao_numerador: new Set(),
      conversao_denominador: new Set(),
      transacoes: new Set(),
      itens: new Map(),
      categorias: new Map(),
      equipe: new Map(),
      series: new Map()
    }]));
    const periodLength = (range) => Math.max(1, Math.round((Date.parse(`${range.end}T00:00:00Z`) - Date.parse(`${range.start}T00:00:00Z`)) / 86400000) + 1);
    const seriesGranularity = Math.max(periodLength(ranges.atual), periodLength(ranges.anterior)) <= 62 ? 'dia' : 'mês';

    const drillMatches = (entityType, entityId, categoryId, personId) => {
      if (!drilldown_tipo || !drilldown_id) return true;
      if (drilldown_tipo === 'profissional') return true;
      if (drilldown_tipo === 'tipo_receita') {
        return (drilldown_id === 'servicos' && entityType === 'servico') ||
          (drilldown_id === 'produtos' && entityType === 'produto');
      }
      if (drilldown_tipo === entityType) return String(entityId || '') === String(drilldown_id);
      if (drilldown_tipo === `categoria_${entityType}`) return String(categoryId || 'sem_categoria') === String(drilldown_id);
      return true;
    };
    const addLine = (period, { type, id, name, categoryId, categoryName, quantity, value, personId, date, transactionId }) => {
      const revenueKey = type === 'servico' ? 'receita_servicos' : 'receita_produtos';
      const amount = Number.isFinite(Number(value)) ? Number(value) : 0;
      const qty = Number.isFinite(Number(quantity)) ? Number(quantity) : 0;
      period[revenueKey] += amount;
      period.transacoes.add(transactionId);

      const entityKey = `${type}:${id || normalizeFilter(name)}`;
      if (!period.itens.has(entityKey)) {
        period.itens.set(entityKey, {
          chave: entityKey,
          tipo: type === 'servico' ? 'Serviço' : 'Produto',
          entidade_tipo: type,
          entidade_id: id || null,
          nome: name || (type === 'servico' ? 'Serviço sem identificação' : 'Produto sem identificação'),
          categoria_id: categoryId || 'sem_categoria',
          categoria: categoryName || 'Sem categoria',
          quantidade: 0,
          faturamento: 0
        });
      }
      const item = period.itens.get(entityKey);
      item.quantidade += qty;
      item.faturamento += amount;

      const categoryKey = `${type}:${categoryId || 'sem_categoria'}`;
      if (!period.categorias.has(categoryKey)) {
        period.categorias.set(categoryKey, {
          chave: categoryKey,
          tipo: type === 'servico' ? 'Serviços' : 'Produtos',
          entidade_tipo: type,
          categoria_id: categoryId || 'sem_categoria',
          categoria: categoryName || 'Sem categoria',
          faturamento: 0,
          quantidade: 0
        });
      }
      const category = period.categorias.get(categoryKey);
      category.faturamento += amount;
      category.quantidade += qty;

      const staffId = personId ? String(personId) : 'sem_profissional';
      if (!period.equipe.has(staffId)) {
        period.equipe.set(staffId, {
          colaborador_id: staffId,
          nome: colaboradorMap.get(staffId) || 'Sem profissional',
          faturamento: 0,
          receita_servicos: 0,
          receita_produtos: 0
        });
      }
      const staff = period.equipe.get(staffId);
      staff.faturamento += amount;
      if (type === 'servico') staff.receita_servicos += amount;
      else staff.receita_produtos += amount;

      const range = ranges[period === periodData.atual ? 'atual' : 'anterior'];
      const pointDate = date;
      const bucketIndex = seriesGranularity === 'dia'
        ? Math.max(0, Math.floor((Date.parse(`${pointDate}T00:00:00Z`) - Date.parse(`${range.start}T00:00:00Z`)) / 86400000))
        : Math.max(0, (Number(pointDate.slice(0, 4)) - Number(range.start.slice(0, 4))) * 12 + Number(pointDate.slice(5, 7)) - Number(range.start.slice(5, 7)));
      const seriesKey = String(bucketIndex + 1);
      if (!period.series.has(seriesKey)) period.series.set(seriesKey, { indice: bucketIndex + 1, faturamento: 0 });
      period.series.get(seriesKey).faturamento += amount;
      period._granularity = seriesGranularity;
    };

    for (const ag of agendamentos) {
      const date = toAgendaDate(ag.data_hora);
      const periodNames = periodNamesFor(date);
      if (!periodNames.length) continue;
      let items = parseItems(ag.itens);
      if (!items.length && Number(ag.valor_total || 0) > 0) {
        items = [{ servico_id: null, nome: 'Atendimento sem itens detalhados', valor: Number(ag.valor_total || 0), colaborador_id: null }];
      }
      const lines = items.map(item => {
        const service = servicoMap.get(String(item.servico_id || ''));
        return {
          item,
          service,
          categoryId: service?.categoria_id || item.categoria_id || 'sem_categoria',
          categoryName: service?.categoria_nome || service?.categoria || categoriaMap.get(String(service?.categoria_id || '')) || 'Sem categoria',
          personId: item.colaborador_id || (Array.isArray(ag.profissionais) ? ag.profissionais[0] : null)
        };
      }).filter(({ item, service, categoryId, personId }) =>
        filteredType('servicos') &&
        drillMatches('servico', item.servico_id, categoryId, personId) &&
        (!drilldown_tipo || !drilldown_tipo.startsWith('categoria_') || drilldown_tipo !== 'categoria_produto') &&
        (!drilldown_tipo || drilldown_tipo !== 'produto') &&
        (colaborador_id === 'todos' || String(item.colaborador_id || '') === String(colaborador_id) || String(item.auxiliar_id || '') === String(colaborador_id)) &&
        (drilldown_tipo !== 'profissional' || String(item.colaborador_id || '') === String(drilldown_id) || String(item.auxiliar_id || '') === String(drilldown_id))
      );
      for (const periodName of periodNames) {
        const period = periodData[periodName];
        const isConcluded = ag.status === 'concluido';
        const transactionId = `A:${ag.id}`;
        if (ag.status !== 'cancelado' && lines.length) period.conversao_denominador.add(transactionId);
        if (isConcluded && lines.length) period.conversao_numerador.add(transactionId);
        if (!isConcluded || !lines.length) continue;
        period.atendimentos_concluidos++;
        lines.forEach(({ item, service, categoryId, categoryName, personId }) => {
          const cat = categoryName !== 'Sem categoria' ? categoryName : 'Sem categoria';
          addLine(period, {
            type: 'servico',
            id: item.servico_id || null,
            name: item.nome || service?.nome,
            categoryId,
            categoryName: cat,
            quantity: 1,
            value: item.valor,
            personId,
            date,
            transactionId
          });
        });
      }
    }

    for (const venda of vendas) {
      const date = toAgendaDate(venda.data_venda);
      const periodNames = periodNamesFor(date);
      if (!periodNames.length) continue;
      let items = parseItems(venda.itens);
      if (!items.length) {
        items = [{ produto_id: venda.produto_id, produto_nome: venda.produto_nome, quantidade: venda.quantidade, subtotal: venda.valor_total }];
      }
      const lines = items.map(item => {
        const product = produtoMap.get(String(item.produto_id || ''));
        const categoryId = product?.categoria_id || item.categoria_id || 'sem_categoria';
        return {
          item,
          product,
          categoryId,
          categoryName: product?.categoria || product?.categoria_nome || categoriaMap.get(String(product?.categoria_id || '')) || 'Sem categoria',
          personId: venda.colaborador_id
        };
      }).filter(({ item, categoryId, personId }) =>
        filteredType('produtos') &&
        drillMatches('produto', item.produto_id, categoryId, personId) &&
        (!drilldown_tipo || !drilldown_tipo.startsWith('categoria_') || drilldown_tipo !== 'categoria_servico') &&
        (!drilldown_tipo || drilldown_tipo !== 'servico') &&
        (colaborador_id === 'todos' || String(personId || '') === String(colaborador_id)) &&
        (drilldown_tipo !== 'profissional' || String(personId || '') === String(drilldown_id))
      );
      for (const periodName of periodNames) {
        const period = periodData[periodName];
        const isPaid = venda.status === 'pago';
        const transactionId = venda.agendamento_id ? `A:${venda.agendamento_id}` : `V:${venda.id}`;
        if (venda.status !== 'cancelado' && lines.length) period.conversao_denominador.add(transactionId);
        if (isPaid && lines.length) period.conversao_numerador.add(transactionId);
        if (!isPaid || !lines.length) continue;
        period.vendas_pagas++;
        lines.forEach(({ item, product, categoryId, categoryName, personId }) => {
          const quantity = Number(item.quantidade || 0);
          const value = item.subtotal !== undefined && item.subtotal !== null
            ? Number(item.subtotal)
            : Number(item.preco_unitario || 0) * quantity || Number(venda.valor_total || 0);
          addLine(period, {
            type: 'produto',
            id: item.produto_id || null,
            name: item.produto_nome || product?.nome,
            categoryId,
            categoryName,
            quantity,
            value,
            personId,
            date,
            transactionId
          });
        });
      }
    }

    const summarize = (period) => {
      period.quantidade_total = period.transacoes.size;
      period.receita_servicos = Number(period.receita_servicos.toFixed(2));
      period.receita_produtos = Number(period.receita_produtos.toFixed(2));
      period.faturamento_total = Number((period.receita_servicos + period.receita_produtos).toFixed(2));
      period.ticket_medio = period.quantidade_total ? Number((period.faturamento_total / period.quantidade_total).toFixed(2)) : 0;
      period.taxa_conversao = period.conversao_denominador.size
        ? Number((period.conversao_numerador.size / period.conversao_denominador.size * 100).toFixed(2))
        : 0;
      const finalizeMap = (map) => [...map.values()].map(row => Object.fromEntries(
        Object.entries(row).map(([key, value]) => [key, typeof value === 'number' ? Number(value.toFixed(2)) : value])
      ));
      return {
        faturamento_total: period.faturamento_total,
        receita_servicos: period.receita_servicos,
        receita_produtos: period.receita_produtos,
        quantidade_total: period.quantidade_total,
        ticket_medio: period.ticket_medio,
        taxa_conversao: period.taxa_conversao,
        atendimentos_concluidos: period.atendimentos_concluidos,
        vendas_pagas: period.vendas_pagas,
        operacoes_finalizadas: period.conversao_numerador.size,
        operacoes_validas: period.conversao_denominador.size,
        itens: finalizeMap(period.itens),
        categorias: finalizeMap(period.categorias),
        equipe: finalizeMap(period.equipe),
        series: finalizeMap(period.series).sort((a, b) => a.indice - b.indice),
        granularidade: seriesGranularity
      };
    };

    const anterior = summarize(periodData.anterior);
    const atual = summarize(periodData.atual);
    const aggregateRows = (key, fields) => {
      const prev = new Map(anterior[key].map(row => [row.chave || row.colaborador_id, row]));
      const current = new Map(atual[key].map(row => [row.chave || row.colaborador_id, row]));
      const allKeys = new Set([...prev.keys(), ...current.keys()]);
      return [...allKeys].map(id => {
        const a = prev.get(id) || {};
        const b = current.get(id) || {};
        const combined = { ...(a.chave ? a : {}), ...(b.chave ? b : {}) };
        fields.forEach(field => {
          combined[`${field}_anterior`] = Number(a[field] || 0);
          combined[`${field}_atual`] = Number(b[field] || 0);
        });
        return combined;
      });
    };

    const variation = (current, previous) => previous === 0 ? (current > 0 ? 100 : 0) : Number((((current - previous) / previous) * 100).toFixed(2));
    const rows = aggregateRows('itens', ['quantidade', 'faturamento']).map(row => ({
      ...row,
      diferenca: Number((row.faturamento_atual - row.faturamento_anterior).toFixed(2)),
      variacao_quantidade: variation(row.quantidade_atual, row.quantidade_anterior),
      variacao_faturamento: variation(row.faturamento_atual, row.faturamento_anterior),
      participacao_anterior: anterior.faturamento_total ? Number((row.faturamento_anterior / anterior.faturamento_total * 100).toFixed(2)) : 0,
      participacao_atual: atual.faturamento_total ? Number((row.faturamento_atual / atual.faturamento_total * 100).toFixed(2)) : 0
    })).sort((a, b) => b.faturamento_atual - a.faturamento_atual || b.faturamento_anterior - a.faturamento_anterior);

    const mergeChartRows = (collection, idKey, valueKeys) => {
      const prev = new Map(anterior[collection].map(row => [row[idKey], row]));
      const current = new Map(atual[collection].map(row => [row[idKey], row]));
      const ids = new Set([...prev.keys(), ...current.keys()]);
      return [...ids].map(id => {
        const a = prev.get(id) || {};
        const b = current.get(id) || {};
        const output = { ...a, ...b };
        valueKeys.forEach(key => {
          output[`${key}_anterior`] = Number(a[key] || 0);
          output[`${key}_atual`] = Number(b[key] || 0);
        });
        return output;
      });
    };
    const categoryRows = mergeChartRows('categorias', 'chave', ['faturamento', 'quantidade']);
    const teamRows = mergeChartRows('equipe', 'colaborador_id', ['faturamento', 'receita_servicos', 'receita_produtos']);
    const maxBucket = Math.max(
      ...anterior.series.map(row => row.indice),
      ...atual.series.map(row => row.indice),
      0
    );
    const previousSeries = new Map(anterior.series.map(row => [row.indice, row.faturamento]));
    const currentSeries = new Map(atual.series.map(row => [row.indice, row.faturamento]));
    const serie = Array.from({ length: maxBucket }, (_, index) => ({
      indice: index + 1,
      rotulo: `${anterior.granularidade === 'dia' && atual.granularidade === 'dia' ? 'Dia' : 'Mês'} ${index + 1}`,
      anterior: Number(previousSeries.get(index + 1) || 0),
      atual: Number(currentSeries.get(index + 1) || 0)
    }));

    const metrics = ['faturamento_total', 'receita_servicos', 'receita_produtos', 'quantidade_total', 'ticket_medio', 'taxa_conversao'];
    const resumo = Object.fromEntries(metrics.map(key => [key, {
      anterior: anterior[key],
      atual: atual[key],
      diferenca: Number((atual[key] - anterior[key]).toFixed(2)),
      variacao: variation(atual[key], anterior[key])
    }]));

    return res.json({
      periodos: { anterior: { inicio: anterior_inicio, fim: anterior_fim }, atual: { inicio: atual_inicio, fim: atual_fim } },
      filtros: { tipo, colaborador_id, drilldown_tipo, drilldown_id },
      resumo,
      anterior,
      atual,
      itens: rows,
      categorias: categoryRows,
      equipe: teamRows.sort((a, b) => b.faturamento_atual - a.faturamento_atual),
      serie,
      observacao_conversao: 'Taxa operacional: atendimentos concluídos e vendas pagas sobre operações não canceladas registradas no sistema; não representa conversão de leads ou visitantes.'
    });
  } catch (error) {
    return res.status(500).json({ detail: error.message });
  }
};

const relatorioResultadoOperacional = async (req, res, view) => {
  const { data_inicio, data_fim, colaborador_id, categoria_servico, categoria_produto } = req.query;

  if (!validDrePeriod(data_inicio, data_fim)) {
    return res.status(400).json({ detail: 'Defina o período de datas (data_inicio e data_fim)' });
  }

  try {
    const systemConfig = await getConfiguracaoSistemaModel().findOne();
    const descontar_taxa_cartao_comissao = systemConfig ? !!systemConfig.descontar_taxa_cartao_comissao : false;

    // 1. Fetch auxiliary catalogs
    const colaboradores = await getColaboradorModel().findAll({ where: { deletado: 'N' } });
    const colabMap = new Map(colaboradores.map(c => [c.id, c]));
    const colabNameMap = new Map(colaboradores.map(c => [c.id, c.nome]));

    const ColabComissaoServicoModel = getColaboradorComissaoServicoModel();
    const comissoesAvancadas = await ColabComissaoServicoModel.findAll();
    const comissoesAvancadasMap = new Map();
    for (const c of comissoesAvancadas) {
      comissoesAvancadasMap.set(`${c.colaborador_id}_${c.servico_id}`, c);
    }

    const produtos = await getProdutoModel().findAll({ where: { deletado: 'N' } });
    const produtosMap = new Map(produtos.map(p => [p.id, p]));

    const servicos = await getServicoModel().findAll({ where: { deletado: 'N' } });
    const servicosMap = new Map(servicos.map(s => [s.id, s]));

    const categories = await getCategoriaModel().findAll({ where: { deletado: 'N' } });
    const categoryMap = new Map(categories.map(c => [c.id, c.nome]));

    // 2. Fetch rates
    const rates = await getTaxaCartaoModel().findAll();
    const period = agendaPeriod(data_inicio, data_fim);

    // 3. Fetch completed agendamentos in period
    const ags = await getAgendamentoModel().findAll({
      where: {
        status: 'concluido',
        deletado: 'N',
        data_hora: period
      }
    });

    // 4. Fetch paid product sales in period
    const vendas = await getVendaDiretaModel().findAll({
      where: {
        status: 'pago',
        deletado: 'N',
        data_venda: period
      }
    });

    // 5. Fetch associated payments
    const agIds = ags.map(a => a.id);
    const vIds = vendas.map(v => v.id);
    const payments = (agIds.length > 0 || vIds.length > 0)
      ? await getPagamentoModel().findAll({
          where: {
            [Op.or]: [
              { agendamento_id: { [Op.in]: agIds } },
              { venda_direta_id: { [Op.in]: vIds } }
            ],
            deletado: 'N'
          }
        })
      : [];

    const paymentsByAgId = {};
    const paymentsByVendaId = {};
    payments.forEach(p => {
      if (p.agendamento_id) {
        if (!paymentsByAgId[p.agendamento_id]) paymentsByAgId[p.agendamento_id] = [];
        paymentsByAgId[p.agendamento_id].push(p);
      }
      if (p.venda_direta_id) {
        if (!paymentsByVendaId[p.venda_direta_id]) paymentsByVendaId[p.venda_direta_id] = [];
        paymentsByVendaId[p.venda_direta_id].push(p);
      }
    });

    // Helper: get proportional cost of an insumo item
    const getCustoProp = (pu) => {
      if (pu.custo_proporcional !== undefined && Number(pu.custo_proporcional) > 0) {
        return Number(pu.custo_proporcional);
      }
      let custoUnitario = Number(pu.custo_unitario || 0);
      let qtyPorUnidade = Number(pu.quantidade_por_unidade || 0);
      if (custoUnitario === 0 || qtyPorUnidade === 0) {
        const prod = produtosMap.get(pu.produto_id);
        if (prod) {
          if (custoUnitario === 0) custoUnitario = Number(prod.custo_unitario || 0);
          if (qtyPorUnidade === 0) qtyPorUnidade = Number(prod.quantidade_por_unidade || 0);
        }
      }
      if (qtyPorUnidade > 0) {
        return custoUnitario / qtyPorUnidade;
      }
      return custoUnitario;
    };

    // ----------------------------------------------------
    // PROCESS SERVICES DATA
    // ----------------------------------------------------
    const listServicesFiltered = [];
    ags.forEach(ag => {
      let items = [];
      try {
        items = typeof ag.itens === 'string' ? JSON.parse(ag.itens) : ag.itens;
      } catch (e) {
        items = ag.itens || [];
      }
      if (!Array.isArray(items) || items.length === 0) {
        items = [{ nome: 'Atendimento sem itens detalhados', valor: Number(ag.valor_total || 0), produtos_utilizados: [] }];
      }

      const agPayments = paymentsByAgId[ag.id] || [];
      const itemFees = allocateCardFees(agPayments, rates, items.map(item => Number(item.valor || 0)));

      items.forEach((item, itemIndex) => {
        // Filter by collaborator if requested
        if (colaborador_id && colaborador_id !== 'todos') {
          if (item.colaborador_id !== colaborador_id && item.auxiliar_id !== colaborador_id) {
            return;
          }
        }

        // Fetch category name
        const s_model = servicosMap.get(item.servico_id);
        const catId = s_model ? s_model.categoria_id : null;
        const catName = categoryMap.get(catId) || 'Outros';

        // Filter by service category if requested
        if (categoria_servico && categoria_servico !== 'todos') {
          if (String(catId) !== String(categoria_servico) && catName.toLowerCase() !== categoria_servico.toLowerCase()) {
            return;
          }
        }

        // Calculate insumos (cost of products utilized)
        let insumoCost = 0;
        const prodUtils = item.produtos_utilizados || [];
        prodUtils.forEach(pu => {
          const c_prop = getCustoProp(pu);
          insumoCost += Number(pu.quantidade || 0) * c_prop;
        });

        // Determine base commission
        let val_serv_comissao = Number(item.valor || 0);
        if (item.valor_original !== undefined && item.valor_original !== item.valor) {
          let descApplied = ag.desconto_aplicado;
          if (typeof descApplied === 'string') {
            try { descApplied = JSON.parse(descApplied); } catch (e) {}
          }
          if (descApplied && descApplied.incide_comissao === false) {
            val_serv_comissao = Number(item.valor_original || item.valor);
          }
        }

        const baseComOriginal = item.base_comissao_original !== undefined
          ? Number(item.base_comissao_original)
          : Math.max(0, val_serv_comissao - insumoCost);

        const taxa_cartao_descontada = item.taxa_cartao_descontada !== undefined
          ? Number(item.taxa_cartao_descontada)
          : 0;

        let baseCom = baseComOriginal;
        if (descontar_taxa_cartao_comissao) {
          baseCom = Math.max(0, baseComOriginal - taxa_cartao_descontada);
        }

        // Calculate principal collaborator commission
        let comissaoVal = 0;
        const colabPrincipal = colabMap.get(item.colaborador_id);
        if (colabPrincipal) {
          if (!colaborador_id || colaborador_id === 'todos' || String(item.colaborador_id) === String(colaborador_id)) {
            const temAuxiliar = !!(item.auxiliar_id && String(item.auxiliar_id).trim() !== "" && String(item.auxiliar_id).trim() !== "null");
            if (item.comissao_valor_calculado !== undefined && item.comissao_valor_calculado !== null) {
              comissaoVal += Number(item.comissao_valor_calculado);
            } else {
              let pct;
              if (colabPrincipal.usar_comissao_avancada) {
                const key = `${colabPrincipal.id}_${item.servico_id}`;
                const comAvancada = comissoesAvancadasMap.get(key);
                if (comAvancada) {
                  pct = temAuxiliar
                    ? Number(comAvancada.comissao_ajuda !== null && comAvancada.comissao_ajuda !== undefined ? comAvancada.comissao_ajuda : 30)
                    : Number(comAvancada.comissao_sozinho !== null && comAvancada.comissao_sozinho !== undefined ? comAvancada.comissao_sozinho : (comAvancada.comissao_principal || 0));
                } else {
                  pct = temAuxiliar
                    ? Number(colabPrincipal.comissao_ajuda != null ? colabPrincipal.comissao_ajuda : 30)
                    : Number(colabPrincipal.comissao_sozinho != null ? colabPrincipal.comissao_sozinho : (colabPrincipal.comissao_principal || 0));
                }
              } else {
                pct = temAuxiliar
                  ? Number(colabPrincipal.comissao_ajuda != null ? colabPrincipal.comissao_ajuda : 30)
                  : Number(colabPrincipal.comissao_sozinho != null ? colabPrincipal.comissao_sozinho : (colabPrincipal.comissao_principal || 0));
              }
              comissaoVal += baseCom * (pct / 100);
            }
          }
        }

        // Calculate auxiliary collaborator commission
        const colabAuxiliar = colabMap.get(item.auxiliar_id);
        if (colabAuxiliar) {
          if (!colaborador_id || colaborador_id === 'todos' || String(item.auxiliar_id) === String(colaborador_id)) {
            if (item.comissao_valor_calculado_auxiliar !== undefined && item.comissao_valor_calculado_auxiliar !== null) {
              comissaoVal += Number(item.comissao_valor_calculado_auxiliar);
            } else {
              let pct;
              if (colabAuxiliar.usar_comissao_avancada) {
                const key = `${colabAuxiliar.id}_${item.servico_id}`;
                const comAvancada = comissoesAvancadasMap.get(key);
                if (comAvancada) {
                  pct = Number(comAvancada.comissao_auxiliar !== null && comAvancada.comissao_auxiliar !== undefined ? comAvancada.comissao_auxiliar : 0);
                } else {
                  pct = Number(colabAuxiliar.comissao_auxiliar || 0);
                }
              } else {
                pct = Number(colabAuxiliar.comissao_auxiliar || 0);
              }
              comissaoVal += baseCom * (pct / 100);
            }
          }
        }

        // Calculate proportional fee
        const txFee = itemFees[itemIndex];

        listServicesFiltered.push({
          agendamento_id: ag.id,
          numero: ag.numero ? String(ag.numero).padStart(6, '0') + ' | S' : '-',
          data: ag.data_hora,
          cliente: ag.cliente_nome || 'Consumidor',
          profissional: colabNameMap.get(item.colaborador_id) || 'Nenhum',
          servico_nome: item.nome,
          faturamento: Number(item.valor || 0),
          insumos: Number(insumoCost.toFixed(2)),
          comissao: Number(comissaoVal.toFixed(2)),
          taxas: Number(txFee.toFixed(2)),
          resultado_operacional: Number((Number(item.valor || 0) - insumoCost - comissaoVal - txFee).toFixed(2))
        });
      });
    });

    // ----------------------------------------------------
    // PROCESS PRODUCTS DATA
    // ----------------------------------------------------
    const listProductsFiltered = [];
    vendas.forEach(v => {
      // Carrinho support
      let parsedItems = v.itens;
      if (typeof parsedItems === 'string') { try { parsedItems = JSON.parse(parsedItems); } catch { parsedItems = []; } }
      const itensVenda = Array.isArray(parsedItems) && parsedItems.length > 0
        ? parsedItems
        : [{ produto_id: v.produto_id, produto_nome: v.produto_nome, quantidade: v.quantidade, subtotal: v.valor_total, comissao_pct: null }];

      const vPayments = paymentsByVendaId[v.id] || [];
      const itemFees = allocateCardFees(vPayments, rates, itensVenda.map(item => Number(item.subtotal ?? Number(item.preco_unitario || 0) * Number(item.quantidade || 0))));

      itensVenda.forEach((item, itemIndex) => {
        // Filter by collaborator
        if (colaborador_id && colaborador_id !== 'todos') {
          if (v.colaborador_id !== colaborador_id) return;
        }

        // Fetch category
        const prod = produtosMap.get(item.produto_id);
        const catId = prod ? prod.categoria_id : null;
        const catName = prod ? (prod.categoria || categoryMap.get(catId) || 'Nenhuma') : 'Nenhuma';

        // Filter by product category
        if (categoria_produto && categoria_produto !== 'todos') {
          if (String(catId) !== String(categoria_produto) && catName.toLowerCase() !== categoria_produto.toLowerCase()) {
            return;
          }
        }

        // Fetch historical cost at sale or current fallback
        let itemCost = 0;
        if (item.custo_unitario !== undefined && item.custo_unitario !== null) {
          itemCost = Number(item.quantidade) * Number(item.custo_unitario);
        } else {
          itemCost = Number(item.quantidade) * (prod ? Number(prod.custo_unitario || 0) : 0);
        }

        // Calculate commission
        let pct = item.comissao_pct != null ? Number(item.comissao_pct) : null;
        if (pct == null) {
          pct = prod ? Number(prod.comissao || 0) : 0;
        }
        
        let val_item_comissao = Number(item.subtotal || item.preco_unitario * item.quantidade || 0);
        if (item.preco_unitario_original !== undefined) {
          let descApplied = v.desconto_aplicado;
          if (typeof descApplied === 'string') {
            try { descApplied = JSON.parse(descApplied); } catch (e) {}
          }
          if (descApplied && descApplied.incide_comissao === false) {
            val_item_comissao = Number(item.preco_unitario_original) * Number(item.quantidade);
          }
        }
        const comVal = val_item_comissao * (pct / 100);

        // Calculate proportional fee
        const txFee = itemFees[itemIndex];

        listProductsFiltered.push({
          venda_id: v.id,
          numero: v.numero_venda ? String(v.numero_venda).padStart(6, '0') + ' | V' : '-',
          data: v.data_venda,
          cliente: v.cliente_nome || 'Consumidor',
          profissional: v.colaborador_nome || 'Nenhum',
          produto_nome: item.produto_nome || (prod ? prod.nome : 'Produto Desconhecido'),
          quantidade: Number(item.quantidade || 0),
          faturamento: Number(item.subtotal || 0),
          cmv: Number(itemCost.toFixed(2)),
          comissao: Number(comVal.toFixed(2)),
          taxas: Number(txFee.toFixed(2)),
          resultado_operacional: Number((Number(item.subtotal || 0) - itemCost - comVal - txFee).toFixed(2))
        });
      });
    });

    // ----------------------------------------------------
    // AGGREGATION: RENTABILIDADE POR SERVIÇO
    // ----------------------------------------------------
    const servicesSummaryMap = {};
    listServicesFiltered.forEach(s => {
      const name = s.servico_nome;
      if (!servicesSummaryMap[name]) {
        servicesSummaryMap[name] = {
          servico_nome: name,
          quantidade: 0,
          faturamento: 0,
          comissao: 0,
          taxas: 0,
          insumos: 0,
          resultado_operacional: 0
        };
      }
      servicesSummaryMap[name].quantidade += 1;
      servicesSummaryMap[name].faturamento += s.faturamento;
      servicesSummaryMap[name].comissao += s.comissao;
      servicesSummaryMap[name].taxas += s.taxas;
      servicesSummaryMap[name].insumos += s.insumos;
      servicesSummaryMap[name].resultado_operacional += s.resultado_operacional;
    });

    const servicosSummaryList = Object.values(servicesSummaryMap).map(s => {
      s.faturamento = Number(s.faturamento.toFixed(2));
      s.comissao = Number(s.comissao.toFixed(2));
      s.taxas = Number(s.taxas.toFixed(2));
      s.insumos = Number(s.insumos.toFixed(2));
      s.resultado_operacional = Number(s.resultado_operacional.toFixed(2));
      s.margem = s.faturamento > 0 ? Number(((s.resultado_operacional / s.faturamento) * 100).toFixed(2)) : 0;
      return s;
    });

    // ----------------------------------------------------
    // AGGREGATION: RENTABILIDADE POR PRODUTO
    // ----------------------------------------------------
    const productsSummaryMap = {};
    listProductsFiltered.forEach(p => {
      const name = p.produto_nome;
      if (!productsSummaryMap[name]) {
        productsSummaryMap[name] = {
          produto_nome: name,
          quantidade: 0,
          faturamento: 0,
          cmv: 0,
          taxas: 0,
          comissao: 0,
          resultado_operacional: 0
        };
      }
      productsSummaryMap[name].quantidade += p.quantidade;
      productsSummaryMap[name].faturamento += p.faturamento;
      productsSummaryMap[name].cmv += p.cmv;
      productsSummaryMap[name].taxas += p.taxas;
      productsSummaryMap[name].comissao += p.comissao;
      productsSummaryMap[name].resultado_operacional += p.resultado_operacional;
    });

    const produtosSummaryList = Object.values(productsSummaryMap).map(p => {
      p.faturamento = Number(p.faturamento.toFixed(2));
      p.cmv = Number(p.cmv.toFixed(2));
      p.taxas = Number(p.taxas.toFixed(2));
      p.comissao = Number(p.comissao.toFixed(2));
      p.resultado_operacional = Number(p.resultado_operacional.toFixed(2));
      p.margem = p.faturamento > 0 ? Number(((p.resultado_operacional / p.faturamento) * 100).toFixed(2)) : 0;
      return p;
    });

    // ----------------------------------------------------
    // AGGREGATION: ANALÍTICO POR VENDA
    // ----------------------------------------------------
    const salesAnalyticMap = {};
    
    // Process Services
    listServicesFiltered.forEach(s => {
      const key = `S-${s.agendamento_id}`;
      if (!salesAnalyticMap[key]) {
        salesAnalyticMap[key] = {
          numero: s.numero,
          data: s.data,
          cliente: s.cliente,
          profissional: s.profissional,
          valor_produtos: 0,
          valor_servicos: 0,
          faturamento_total: 0,
          cmv: 0,
          comissao: 0,
          taxas: 0,
          resultado_operacional: 0
        };
      }
      salesAnalyticMap[key].valor_servicos += s.faturamento;
      salesAnalyticMap[key].faturamento_total += s.faturamento;
      salesAnalyticMap[key].cmv += s.insumos;
      salesAnalyticMap[key].comissao += s.comissao;
      salesAnalyticMap[key].taxas += s.taxas;
      salesAnalyticMap[key].resultado_operacional += s.resultado_operacional;
    });

    // Process Products
    listProductsFiltered.forEach(p => {
      const key = `V-${p.venda_id}`;
      if (!salesAnalyticMap[key]) {
        salesAnalyticMap[key] = {
          numero: p.numero,
          data: p.data,
          cliente: p.cliente,
          profissional: p.profissional,
          valor_produtos: 0,
          valor_servicos: 0,
          faturamento_total: 0,
          cmv: 0,
          comissao: 0,
          taxas: 0,
          resultado_operacional: 0
        };
      }
      salesAnalyticMap[key].valor_produtos += p.faturamento;
      salesAnalyticMap[key].faturamento_total += p.faturamento;
      salesAnalyticMap[key].cmv += p.cmv;
      salesAnalyticMap[key].comissao += p.comissao;
      salesAnalyticMap[key].taxas += p.taxas;
      salesAnalyticMap[key].resultado_operacional += p.resultado_operacional;
    });

    const salesAnalyticList = Object.values(salesAnalyticMap).map(sale => {
      sale.valor_produtos = Number(sale.valor_produtos.toFixed(2));
      sale.valor_servicos = Number(sale.valor_servicos.toFixed(2));
      sale.faturamento_total = Number(sale.faturamento_total.toFixed(2));
      sale.cmv = Number(sale.cmv.toFixed(2));
      sale.comissao = Number(sale.comissao.toFixed(2));
      sale.taxas = Number(sale.taxas.toFixed(2));
      sale.resultado_operacional = Number(sale.resultado_operacional.toFixed(2));
      sale.margem = sale.faturamento_total > 0 ? Number(((sale.resultado_operacional / sale.faturamento_total) * 100).toFixed(2)) : 0;
      return sale;
    });

    // ----------------------------------------------------
    // AGGREGATION: CONSOLIDADO
    // ----------------------------------------------------
    let receitaServicos = 0;
    let receitaProdutos = 0;
    let cmvTotal = 0;
    let comissoesTotal = 0;
    let taxasTotal = 0;

    listServicesFiltered.forEach(s => {
      receitaServicos += s.faturamento;
      cmvTotal += s.insumos;
      comissoesTotal += s.comissao;
      taxasTotal += s.taxas;
    });

    listProductsFiltered.forEach(p => {
      receitaProdutos += p.faturamento;
      cmvTotal += p.cmv;
      comissoesTotal += p.comissao;
      taxasTotal += p.taxas;
    });

    const receitaTotal = receitaServicos + receitaProdutos;
    const resultadoOperacional = receitaTotal - cmvTotal - comissoesTotal - taxasTotal;
    const margemOperacional = receitaTotal > 0 ? (resultadoOperacional / receitaTotal) * 100 : 0;

    const consolidado = {
      receita_servicos: Number(receitaServicos.toFixed(2)),
      receita_produtos: Number(receitaProdutos.toFixed(2)),
      receita_total: Number(receitaTotal.toFixed(2)),
      cmv: Number(cmvTotal.toFixed(2)),
      comissoes: Number(comissoesTotal.toFixed(2)),
      taxas: Number(taxasTotal.toFixed(2)),
      resultado_operacional: Number(resultadoOperacional.toFixed(2)),
      margem_operacional: Number(margemOperacional.toFixed(2))
    };

    // A rota define a visão. Nunca aceitar essa escolha dos parâmetros do cliente.
    if (view === 'resultado_consolidado') return res.json({ consolidado });
    if (view === 'rentabilidade_servicos') return res.json({ servicos: servicosSummaryList, detalhes_servicos: listServicesFiltered });
    if (view === 'rentabilidade_produtos') return res.json({ produtos: produtosSummaryList, detalhes_produtos: listProductsFiltered });
    if (view === 'analitico_vendas') return res.json({ vendas: salesAnalyticList });
    res.json({
      consolidado,
      servicos: servicosSummaryList,
      produtos: produtosSummaryList,
      vendas: salesAnalyticList,
      detalhes_servicos: listServicesFiltered,
      detalhes_produtos: listProductsFiltered,
      descontar_taxa_cartao_comissao
    });
  } catch (error) {
    console.error('OPERATIONAL RESULT REPORT ERROR:', error.message, error.stack);
    res.status(500).json({ detail: error.message });
  }
};

const relatorioEstoque = async (req, res) => {
  const { categorias, produto_id } = req.query;

  try {
    const where = { deletado: 'N' };

    if (produto_id) {
      where.id = produto_id;
    }

    let categoriasIds = [];
    if (categorias && categorias !== 'todos' && categorias !== '') {
      if (typeof categorias === 'string') {
        categoriasIds = categorias.split(',').filter(Boolean);
      } else if (Array.isArray(categorias)) {
        categoriasIds = categorias.filter(Boolean);
      }
    }

    if (categoriasIds.length > 0) {
      where.categoria_id = { [Op.in]: categoriasIds };
    }

    const produtos = await getProdutoModel().findAll({
      where,
      order: [['nome', 'ASC']]
    });

    const categoriesList = await getCategoriaModel().findAll({
      where: { deletado: 'N' }
    });
    const categoriesMap = new Map(categoriesList.map(c => [c.id, c.nome]));

    const mappedProdutos = produtos.map(p => {
      const quantidadeCusto = getQuantidadeCustoEstoque(p);
      const valorTotalCusto = quantidadeCusto * (p.custo_unitario || 0);
      const valorTotalVenda = quantidadeCusto * (p.preco_venda || 0);
      const statusEstoque = (p.quantidade_estoque || 0) <= (p.estoque_minimo || 0) ? 'alerta' : 'normal';

      return {
        id: p.id,
        nome: p.nome,
        produto_nome: p.nome,
        categoria_id: p.categoria_id,
        categoria_nome: categoriesMap.get(p.categoria_id) || p.categoria || 'Sem Categoria',
        unidade_medida: p.unidade_medida || 'un',
        quantidade_estoque: p.quantidade_estoque || 0,
        estoque_minimo: p.estoque_minimo || 0,
        custo_unitario: p.custo_unitario || 0,
        preco_venda: p.preco_venda || 0,
        valor_total_custo: valorTotalCusto,
        valor_total_venda: valorTotalVenda,
        status_estoque: statusEstoque,
        uso_exclusivo_servicos: p.uso_exclusivo_servicos || false,
        quantidade_por_unidade: p.quantidade_por_unidade || 0,
        quantidade_por_embalagem: p.quantidade_por_unidade || 0,
        unidade_medida_insumo: p.unidade_medida_insumo || ''
      };
    });

    let totalItens = 0;
    let totalCustoEstoque = 0;
    let totalVendaEstoque = 0;
    let itensAlerta = 0;

    mappedProdutos.forEach(p => {
      totalItens += p.quantidade_estoque;
      totalCustoEstoque += p.valor_total_custo;
      totalVendaEstoque += p.valor_total_venda;
      if (p.status_estoque === 'alerta') {
        itensAlerta += 1;
      }
    });

    const porCategoria = {};
    mappedProdutos.forEach(p => {
      const catName = p.categoria_nome;
      if (!porCategoria[catName]) {
        porCategoria[catName] = {
          quantidade_produtos: 0,
          total_itens: 0,
          valor_custo: 0,
          valor_venda: 0
        };
      }
      porCategoria[catName].quantidade_produtos += 1;
      porCategoria[catName].total_itens += p.quantidade_estoque;
      porCategoria[catName].valor_custo += p.valor_total_custo;
      porCategoria[catName].valor_venda += p.valor_total_venda;
    });

    res.json({
      produtos: mappedProdutos,
      totais: {
        total_produtos: mappedProdutos.length,
        total_itens: totalItens,
        total_custo: totalCustoEstoque,
        total_venda: totalVendaEstoque,
        itens_alerta: itensAlerta
      },
      por_categoria: porCategoria
    });
  } catch (error) {
    console.error('ESTOQUE REPORT ERROR:', error.message, error.stack);
    res.status(500).json({ detail: error.message });
  }
};

const relatorioMovimentacaoEstoque = async (req, res) => {
  const { categorias, produto_id, data_inicio, data_fim } = req.query;
  try {
    const { getMovimentacaoEstoqueModel } = await import('../models/MovimentacaoEstoque.js');
    
    const where = {};
    if (data_inicio && data_fim) {
      where.criado_em = agendaPeriod(data_inicio, data_fim);
    }

    if (produto_id) {
      where.produto_id = produto_id;
    }

    const movimentacoes = await getMovimentacaoEstoqueModel().findAll({
      where,
      order: [['criado_em', 'DESC']]
    });

    const vendaIds = [...new Set(movimentacoes.filter(m => m.referencia_id).map(m => m.referencia_id))];
    const agendamentoIds = [...new Set(movimentacoes
      .filter(m => m.referencia_id && (m.motivo || '').startsWith('Consumo de insumos - Agendamento:'))
      .map(m => m.referencia_id))];
    let vendasMap = new Map();
    if (vendaIds.length > 0) {
      const vendas = await getVendaDiretaModel().findAll({
        where: { id: { [Op.in]: vendaIds } }
      });
      vendasMap = new Map(vendas.map(v => [v.id, v]));
    }

    let agendamentosMap = new Map();
    if (agendamentoIds.length > 0) {
      const agendamentos = await getAgendamentoModel().findAll({
        where: { id: { [Op.in]: agendamentoIds } }
      });
      agendamentosMap = new Map(agendamentos.map(ag => [ag.id, ag]));
    }

    const produtosIds = [...new Set(movimentacoes.map(m => m.produto_id))];
    const whereProdutos = { id: { [Op.in]: produtosIds } };
    
    let categoriasIds = [];
    if (categorias && categorias !== 'todos' && categorias !== '') {
      categoriasIds = (typeof categorias === 'string' ? categorias.split(',') : categorias).filter(Boolean);
    }

    const produtos = await getProdutoModel().findAll({
      where: whereProdutos
    });
    const produtosMap = new Map(produtos.map(p => [p.id, p]));

    const categoriesList = await getCategoriaModel().findAll({ where: { deletado: 'N' } });
    const categoriesMap = new Map(categoriesList.map(c => [c.id, c.nome]));

    let totalEntradas = 0;
    let totalSaidas = 0;
    let totalAjustes = 0;

    const filtradas = movimentacoes.filter(m => {
      const prod = produtosMap.get(m.produto_id);
      if (!prod) return false;
      if (categoriasIds.length > 0 && !categoriasIds.includes(prod.categoria_id)) {
        return false;
      }
      return true;
    }).map(m => {
      const prod = produtosMap.get(m.produto_id);
      const catNome = prod ? (categoriesMap.get(prod.categoria_id) || prod.categoria || 'Sem Categoria') : 'Sem Categoria';
      
      const q = Math.abs(m.quantidade);
      if (m.tipo === 'entrada') totalEntradas += q;
      else if (m.tipo === 'saida') totalSaidas += q;
      else if (m.tipo === 'ajuste') totalAjustes += q;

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

      return {
        id: m.id,
        data: m.criado_em,
        criado_em: m.criado_em,
        produto_id: m.produto_id,
        produto_nome: m.produto_nome || (prod ? prod.nome : 'Produto Desconhecido'),
        categoria_nome: catNome,
        tipo: m.tipo,
        quantidade: m.quantidade,
        quantidade_anterior: m.quantidade_anterior,
        quantidade_atual: m.quantidade_atual,
        valor_unitario: m.valor_unitario || 0,
        valor_total: Math.abs(getQuantidadeCustoEstoque(prod, m.quantidade)) * (m.valor_unitario || 0),
        motivo: motivoFormatado,
        usuario_nome: m.usuario_nome || 'Sistema',
        unidade_medida: prod ? (prod.unidade_medida || 'un') : 'un',
        quantidade_por_unidade: prod ? (prod.quantidade_por_unidade || 0) : 0,
        quantidade_por_embalagem: prod ? (prod.quantidade_por_unidade || 0) : 0,
        unidade_medida_insumo: prod ? (prod.unidade_medida_insumo || '') : ''
      };
    });

    res.json({
      movimentacoes: filtradas,
      totais: {
        total_entradas: totalEntradas,
        total_saidas: totalSaidas,
        total_ajustes: totalAjustes,
        total_movimentacoes: filtradas.length
      }
    });
  } catch (error) {
    console.error('MOVIMENTACAO ESTOQUE ERROR:', error.message, error.stack);
    res.status(500).json({ detail: error.message });
  }
};

const relatorioEstoqueAbaixoMinimo = async (req, res) => {
  const { categorias, produto_id } = req.query;
  try {
    const where = {
      deletado: 'N',
      quantidade_estoque: { [Op.lte]: sequelize.col('estoque_minimo') }
    };

    if (produto_id) {
      where.id = produto_id;
    }

    let categoriasIds = [];
    if (categorias && categorias !== 'todos' && categorias !== '') {
      categoriasIds = (typeof categorias === 'string' ? categorias.split(',') : categorias).filter(Boolean);
    }
    if (categoriasIds.length > 0) {
      where.categoria_id = { [Op.in]: categoriasIds };
    }

    const produtos = await getProdutoModel().findAll({
      where,
      order: [['nome', 'ASC']]
    });

    const categoriesList = await getCategoriaModel().findAll({ where: { deletado: 'N' } });
    const categoriesMap = new Map(categoriesList.map(c => [c.id, c.nome]));

    const mapped = produtos.map(p => {
      const diferenca = (p.estoque_minimo || 0) - (p.quantidade_estoque || 0);
      return {
        id: p.id,
        nome: p.nome,
        produto_nome: p.nome,
        categoria_nome: categoriesMap.get(p.categoria_id) || p.categoria || 'Sem Categoria',
        unidade_medida: p.unidade_medida || 'un',
        quantidade_estoque: p.quantidade_estoque || 0,
        estoque_minimo: p.estoque_minimo || 0,
        diferenca: diferenca > 0 ? diferenca : 0,
        custo_unitario: p.custo_unitario || 0,
        valor_total_custo: getQuantidadeCustoEstoque(p) * (p.custo_unitario || 0),
        quantidade_por_unidade: p.quantidade_por_unidade || 0,
        quantidade_por_embalagem: p.quantidade_por_unidade || 0,
        unidade_medida_insumo: p.unidade_medida_insumo || ''
      };
    });

    res.json({
      produtos: mapped,
      totais: {
        total_produtos: mapped.length,
        total_itens: mapped.reduce((acc, p) => acc + p.quantidade_estoque, 0)
      }
    });
  } catch (error) {
    console.error('ABAIXO MINIMO ERROR:', error.message);
    res.status(500).json({ detail: error.message });
  }
};

const relatorioEstoqueSemEstoque = async (req, res) => {
  const { categorias, produto_id } = req.query;
  try {
    const { getMovimentacaoEstoqueModel } = await import('../models/MovimentacaoEstoque.js');
    const where = {
      deletado: 'N',
      quantidade_estoque: { [Op.lte]: 0 }
    };

    if (produto_id) {
      where.id = produto_id;
    }

    let categoriasIds = [];
    if (categorias && categorias !== 'todos' && categorias !== '') {
      categoriasIds = (typeof categorias === 'string' ? categorias.split(',') : categorias).filter(Boolean);
    }
    if (categoriasIds.length > 0) {
      where.categoria_id = { [Op.in]: categoriasIds };
    }

    const produtos = await getProdutoModel().findAll({
      where,
      order: [['nome', 'ASC']]
    });

    const categoriesList = await getCategoriaModel().findAll({ where: { deletado: 'N' } });
    const categoriesMap = new Map(categoriesList.map(c => [c.id, c.nome]));

    const mapped = await Promise.all(produtos.map(async p => {
      const ultimaMov = await getMovimentacaoEstoqueModel().findOne({
        where: { produto_id: p.id },
        order: [['criado_em', 'DESC']]
      });

      return {
        id: p.id,
        nome: p.nome,
        produto_nome: p.nome,
        categoria_nome: categoriesMap.get(p.categoria_id) || p.categoria || 'Sem Categoria',
        unidade_medida: p.unidade_medida || 'un',
        quantidade_estoque: p.quantidade_estoque || 0,
        estoque_minimo: p.estoque_minimo || 0,
        data_ultima_movimentacao: ultimaMov ? ultimaMov.criado_em : null,
        motivo_ultima_movimentacao: ultimaMov ? ultimaMov.motivo : 'Sem movimentações',
        quantidade_por_unidade: p.quantidade_por_unidade || 0,
        quantidade_por_embalagem: p.quantidade_por_unidade || 0,
        unidade_medida_insumo: p.unidade_medida_insumo || ''
      };
    }));

    res.json({
      produtos: mapped,
      totais: {
        total_sem_estoque: mapped.length
      }
    });
  } catch (error) {
    console.error('SEM ESTOQUE ERROR:', error.message);
    res.status(500).json({ detail: error.message });
  }
};

const relatorioEstoqueValorizacao = async (req, res) => {
  const { categorias, produto_id } = req.query;
  try {
    const where = {
      deletado: 'N',
      quantidade_estoque: { [Op.gt]: 0 }
    };

    if (produto_id) {
      where.id = produto_id;
    }

    let categoriasIds = [];
    if (categorias && categorias !== 'todos' && categorias !== '') {
      categoriasIds = (typeof categorias === 'string' ? categorias.split(',') : categorias).filter(Boolean);
    }
    if (categoriasIds.length > 0) {
      where.categoria_id = { [Op.in]: categoriasIds };
    }

    const produtos = await getProdutoModel().findAll({
      where,
      order: [['nome', 'ASC']]
    });

    const categoriesList = await getCategoriaModel().findAll({ where: { deletado: 'N' } });
    const categoriesMap = new Map(categoriesList.map(c => [c.id, c.nome]));

    let totalCusto = 0;
    let totalVenda = 0;
    let totalItens = 0;

    const mapped = produtos.map(p => {
      const quantidadeCusto = getQuantidadeCustoEstoque(p);
      const vCusto = quantidadeCusto * (p.custo_unitario || 0);
      const vVenda = quantidadeCusto * (p.preco_venda || 0);
      const margemPotencial = vVenda - vCusto;

      totalCusto += vCusto;
      totalVenda += vVenda;
      totalItens += p.quantidade_estoque;

      return {
        id: p.id,
        nome: p.nome,
        produto_nome: p.nome,
        categoria_nome: categoriesMap.get(p.categoria_id) || p.categoria || 'Sem Categoria',
        unidade_medida: p.unidade_medida || 'un',
        quantidade_estoque: p.quantidade_estoque || 0,
        custo_unitario: p.custo_unitario || 0,
        preco_venda: p.preco_venda || 0,
        valor_total_custo: vCusto,
        valor_total_venda: vVenda,
        margem_potencial: margemPotencial,
        quantidade_por_unidade: p.quantidade_por_unidade || 0,
        quantidade_por_embalagem: p.quantidade_por_unidade || 0,
        unidade_medida_insumo: p.unidade_medida_insumo || ''
      };
    });

    res.json({
      produtos: mapped,
      totais: {
        total_produtos: mapped.length,
        total_itens: totalItens,
        total_custo: totalCusto,
        total_venda: totalVenda,
        margem_potencial: totalVenda - totalCusto
      }
    });
  } catch (error) {
    console.error('VALORIZACAO ERROR:', error.message);
    res.status(500).json({ detail: error.message });
  }
};

const relatorioEstoqueConsumoInsumos = async (req, res) => {
  const { categorias, produto_id, data_inicio, data_fim } = req.query;
  try {
    const whereAg = {
      status: 'concluido',
      deletado: 'N'
    };
    if (data_inicio && data_fim) {
      whereAg.data_hora = agendaPeriod(data_inicio, data_fim);
    }

    const agendamentos = await getAgendamentoModel().findAll({
      where: whereAg,
      order: [['data_hora', 'ASC']]
    });

    let categoriasIds = [];
    if (categorias && categorias !== 'todos' && categorias !== '') {
      categoriasIds = (typeof categorias === 'string' ? categorias.split(',') : categorias).filter(Boolean);
    }

    const productsList = await getProdutoModel().findAll();
    const productsMap = new Map(productsList.map(p => [p.id, p]));

    const categoriesList = await getCategoriaModel().findAll({ where: { deletado: 'N' } });
    const categoriesMap = new Map(categoriesList.map(c => [c.id, c.nome]));

    const consumos = [];
    let totalConsumidoQty = 0;
    let totalCustoConsumo = 0;

    for (const ag of agendamentos) {
      const itens = Array.isArray(ag.itens) ? ag.itens : [];
      for (const item of itens) {
        const utilized = item.produtos_utilizados || [];
        for (const pu of utilized) {
          if (produto_id && pu.produto_id !== produto_id) continue;

          const prod = productsMap.get(pu.produto_id);
          if (categoriasIds.length > 0) {
            if (!prod || !categoriasIds.includes(prod.categoria_id)) {
              continue;
            }
          }

          const q = Number(pu.quantidade || 0);
          const custoProp = Number(pu.custo_proporcional || pu.custo_unitario || 0);
          const totalCusto = q * custoProp;

          totalConsumidoQty += q;
          totalCustoConsumo += totalCusto;

          consumos.push({
            agendamento_id: ag.id,
            agendamento_numero: ag.numero || ag.id,
            data: ag.data_hora,
            cliente_nome: ag.cliente_nome || 'Cliente Final',
            servico_nome: item.nome || 'Serviço',
            produto_id: pu.produto_id,
            produto_nome: pu.produto_nome || (prod ? prod.nome : 'Produto'),
            categoria_nome: prod ? (categoriesMap.get(prod.categoria_id) || prod.categoria || 'Sem Categoria') : 'Sem Categoria',
            quantidade: q,
            unidade_medida: prod ? (prod.unidade_medida || 'un') : 'un',
            unidade_medida_insumo: pu.unidade_medida_insumo || (prod ? prod.unidade_medida_insumo : 'un') || 'un',
            quantidade_por_unidade: prod ? (prod.quantidade_por_unidade || 0) : 0,
            quantidade_por_embalagem: prod ? (prod.quantidade_por_unidade || 0) : 0,
            custo_unitario: custoProp,
            custo_total: totalCusto,
            valor_total_custo: totalCusto
          });
        }
      }
    }

    res.json({
      consumos,
      totais: {
        total_itens: consumos.length,
        total_quantidade: totalConsumidoQty,
        total_custo: totalCustoConsumo
      }
    });
  } catch (error) {
    console.error('CONSUMO INSUMOS ERROR:', error.message);
    res.status(500).json({ detail: error.message });
  }
};

const relatorioEstoqueMaisMovimentados = async (req, res) => {
  const { categorias, produto_id, data_inicio, data_fim } = req.query;
  try {
    const { getMovimentacaoEstoqueModel } = await import('../models/MovimentacaoEstoque.js');
    const where = {};
    if (produto_id) {
      where.produto_id = produto_id;
    }
    if (data_inicio && data_fim) {
      where.criado_em = agendaPeriod(data_inicio, data_fim);
    }

    const movimentacoes = await getMovimentacaoEstoqueModel().findAll({ where });

    let categoriasIds = [];
    if (categorias && categorias !== 'todos' && categorias !== '') {
      categoriasIds = (typeof categorias === 'string' ? categorias.split(',') : categorias).filter(Boolean);
    }

    const produtos = await getProdutoModel().findAll({ where: { deletado: 'N' } });
    const produtosMap = new Map(produtos.map(p => [p.id, p]));

    const categoriesList = await getCategoriaModel().findAll({ where: { deletado: 'N' } });
    const categoriesMap = new Map(categoriesList.map(c => [c.id, c.nome]));

    const agrupado = {};
    for (const m of movimentacoes) {
      const prod = produtosMap.get(m.produto_id);
      if (!prod) continue;
      if (categoriasIds.length > 0 && !categoriasIds.includes(prod.categoria_id)) {
        continue;
      }

      if (!agrupado[m.produto_id]) {
        agrupado[m.produto_id] = {
          id: prod.id,
          nome: prod.nome,
          produto_nome: prod.nome,
          categoria_nome: categoriesMap.get(prod.categoria_id) || prod.categoria || 'Sem Categoria',
          entradas_qty: 0,
          saidas_qty: 0,
          ajustes_qty: 0,
          total_qty: 0
        };
      }

      const q = Math.abs(m.quantidade);
      if (m.tipo === 'entrada') {
        agrupado[m.produto_id].entradas_qty += q;
      } else if (m.tipo === 'saida') {
        agrupado[m.produto_id].saidas_qty += q;
      } else if (m.tipo === 'ajuste') {
        agrupado[m.produto_id].ajustes_qty += q;
      }
      agrupado[m.produto_id].total_qty += q;
    }

    const result = Object.values(agrupado).sort((a, b) => b.total_qty - a.total_qty);

    res.json({
      produtos: result,
      totais: {
        total_produtos: result.length,
        total_movimentado: result.reduce((acc, r) => acc + r.total_qty, 0)
      }
    });
  } catch (error) {
    console.error('MAIS MOVIMENTADOS ERROR:', error.message);
    res.status(500).json({ detail: error.message });
  }
};

const relatorioEstoqueSemMovimentacao = async (req, res) => {
  const { categorias, produto_id, data_inicio, data_fim } = req.query;
  try {
    const { getMovimentacaoEstoqueModel } = await import('../models/MovimentacaoEstoque.js');
    const whereMov = {};
    if (produto_id) {
      whereMov.produto_id = produto_id;
    }
    if (data_inicio && data_fim) {
      whereMov.criado_em = agendaPeriod(data_inicio, data_fim);
    }

    const movimentacoes = await getMovimentacaoEstoqueModel().findAll({
      where: whereMov,
      attributes: ['produto_id']
    });
    const movProdutoIds = new Set(movimentacoes.map(m => m.produto_id));

    const whereProd = { deletado: 'N' };
    if (produto_id) {
      whereProd.id = produto_id;
    }
    let categoriasIds = [];
    if (categorias && categorias !== 'todos' && categorias !== '') {
      categoriasIds = (typeof categorias === 'string' ? categorias.split(',') : categorias).filter(Boolean);
    }
    if (categoriasIds.length > 0) {
      whereProd.categoria_id = { [Op.in]: categoriasIds };
    }

    const produtos = await getProdutoModel().findAll({
      where: whereProd,
      order: [['nome', 'ASC']]
    });

    const categoriesList = await getCategoriaModel().findAll({ where: { deletado: 'N' } });
    const categoriesMap = new Map(categoriesList.map(c => [c.id, c.nome]));

    const result = [];
    for (const p of produtos) {
      if (movProdutoIds.has(p.id)) continue;

      const ultimaMov = await getMovimentacaoEstoqueModel().findOne({
        where: { produto_id: p.id },
        order: [['criado_em', 'DESC']]
      });

      const dataBase = ultimaMov ? new Date(ultimaMov.criado_em) : new Date(p.criado_em || new Date());
      const diffTime = Math.abs(new Date() - dataBase);
      const diffDays = Math.ceil(diffTime / (1000 * 60 * 60 * 24));

      result.push({
        id: p.id,
        nome: p.nome,
        produto_nome: p.nome,
        categoria_nome: categoriesMap.get(p.categoria_id) || p.categoria || 'Sem Categoria',
        quantidade_estoque: p.quantidade_estoque || 0,
        custo_unitario: p.custo_unitario || 0,
        valor_total_custo: getQuantidadeCustoEstoque(p) * (p.custo_unitario || 0),
        data_ultima_mov: ultimaMov ? ultimaMov.criado_em : null,
        data_ultima_movimentacao: ultimaMov ? ultimaMov.criado_em : null,
        dias_sem_movimentacao: diffDays,
        unidade_medida: p.unidade_medida || 'un',
        quantidade_por_unidade: p.quantidade_por_unidade || 0,
        quantidade_por_embalagem: p.quantidade_por_unidade || 0,
        unidade_medida_insumo: p.unidade_medida_insumo || ''
      });
    }

    res.json({
      produtos: result,
      totais: {
        total_produtos: result.length,
        total_valor_custo: result.reduce((acc, p) => acc + p.valor_total_custo, 0)
      }
    });
  } catch (error) {
    console.error('SEM MOVIMENTACAO ERROR:', error.message);
    res.status(500).json({ detail: error.message });
  }
};

const relatorioEstoqueHistoricoAjustes = async (req, res) => {
  const { categorias, produto_id, data_inicio, data_fim } = req.query;
  try {
    const { getMovimentacaoEstoqueModel } = await import('../models/MovimentacaoEstoque.js');
    const where = {
      tipo: 'ajuste'
    };
    if (data_inicio && data_fim) {
      where.criado_em = agendaPeriod(data_inicio, data_fim);
    }
    if (produto_id) {
      where.produto_id = produto_id;
    }

    const movimentacoes = await getMovimentacaoEstoqueModel().findAll({
      where,
      order: [['criado_em', 'DESC']]
    });

    let categoriasIds = [];
    if (categorias && categorias !== 'todos' && categorias !== '') {
      categoriasIds = (typeof categorias === 'string' ? categorias.split(',') : categorias).filter(Boolean);
    }

    const produtos = await getProdutoModel().findAll();
    const produtosMap = new Map(produtos.map(p => [p.id, p]));

    const categoriesList = await getCategoriaModel().findAll({ where: { deletado: 'N' } });
    const categoriesMap = new Map(categoriesList.map(c => [c.id, c.nome]));

    const filtradas = movimentacoes.filter(m => {
      const prod = produtosMap.get(m.produto_id);
      if (categoriasIds.length > 0) {
        if (!prod || !categoriasIds.includes(prod.categoria_id)) {
          return false;
        }
      }
      return true;
    }).map(m => {
      const prod = produtosMap.get(m.produto_id);
      return {
        id: m.id,
        data: m.criado_em,
        criado_em: m.criado_em,
        produto_nome: m.produto_nome || (prod ? prod.nome : 'Produto'),
        categoria_nome: prod ? (categoriesMap.get(prod.categoria_id) || prod.categoria || 'Sem Categoria') : 'Sem Categoria',
        quantidade_anterior: m.quantidade_anterior || 0,
        quantidade_ajustada: m.quantidade,
        quantidade_atual: m.quantidade_atual || 0,
        motivo: m.motivo || '',
        usuario_nome: m.usuario_nome || 'Sistema',
        unidade_medida: prod ? (prod.unidade_medida || 'un') : 'un',
        quantidade_por_unidade: prod ? (prod.quantidade_por_unidade || 0) : 0,
        quantidade_por_embalagem: prod ? (prod.quantidade_por_unidade || 0) : 0,
        unidade_medida_insumo: prod ? (prod.unidade_medida_insumo || '') : ''
      };
    });

    res.json({
      ajustes: filtradas,
      totais: {
        total_ajustes: filtradas.length
      }
    });
  } catch (error) {
    console.error('HISTORICO AJUSTES ERROR:', error.message);
    res.status(500).json({ detail: error.message });
  }
};

const relatorioEstoqueInventario = async (req, res) => {
  const { categorias, produto_id } = req.query;
  try {
    const where = { deletado: 'N' };
    if (produto_id) {
      where.id = produto_id;
    }
    let categoriasIds = [];
    if (categorias && categorias !== 'todos' && categorias !== '') {
      categoriasIds = (typeof categorias === 'string' ? categorias.split(',') : categorias).filter(Boolean);
    }
    if (categoriasIds.length > 0) {
      where.categoria_id = { [Op.in]: categoriasIds };
    }

    const produtos = await getProdutoModel().findAll({
      where,
      order: [['nome', 'ASC']]
    });

    const categoriesList = await getCategoriaModel().findAll({ where: { deletado: 'N' } });
    const categoriesMap = new Map(categoriesList.map(c => [c.id, c.nome]));

    const mapped = produtos.map(p => ({
      id: p.id,
      nome: p.nome,
      produto_nome: p.nome,
      categoria_nome: categoriesMap.get(p.categoria_id) || p.categoria || 'Sem Categoria',
      unidade_medida: p.unidade_medida || 'un',
      quantidade_estoque: p.quantidade_estoque || 0,
      custo_unitario: p.custo_unitario || 0,
      valor_total_custo: getQuantidadeCustoEstoque(p) * (p.custo_unitario || 0),
      quantidade_por_unidade: p.quantidade_por_unidade || 0,
      quantidade_por_embalagem: p.quantidade_por_unidade || 0,
      unidade_medida_insumo: p.unidade_medida_insumo || ''
    }));

    res.json({
      produtos: mapped,
      totais: {
        total_produtos: mapped.length,
        total_itens: mapped.reduce((acc, p) => acc + p.quantidade_estoque, 0),
        total_custo: mapped.reduce((acc, p) => acc + p.valor_total_custo, 0)
      }
    });
  } catch (error) {
    console.error('INVENTARIO ERROR:', error.message);
    res.status(500).json({ detail: error.message });
  }
};

const relatorioEstoquePerdasQuebras = async (req, res) => {
  const { categorias, produto_id, data_inicio, data_fim } = req.query;
  try {
    const { getMovimentacaoEstoqueModel } = await import('../models/MovimentacaoEstoque.js');
    const where = {
      tipo: 'ajuste',
      quantidade: { [Op.lt]: 0 }
    };
    if (data_inicio && data_fim) {
      where.criado_em = agendaPeriod(data_inicio, data_fim);
    }
    if (produto_id) {
      where.produto_id = produto_id;
    }

    const movimentacoes = await getMovimentacaoEstoqueModel().findAll({
      where,
      order: [['criado_em', 'DESC']]
    });

    let categoriasIds = [];
    if (categorias && categorias !== 'todos' && categorias !== '') {
      categoriasIds = (typeof categorias === 'string' ? categorias.split(',') : categorias).filter(Boolean);
    }

    const produtos = await getProdutoModel().findAll();
    const produtosMap = new Map(produtos.map(p => [p.id, p]));

    const categoriesList = await getCategoriaModel().findAll({ where: { deletado: 'N' } });
    const categoriesMap = new Map(categoriesList.map(c => [c.id, c.nome]));

    let totalPerdasQty = 0;
    let totalPerdasValor = 0;

    const filtradas = movimentacoes.filter(m => {
      const prod = produtosMap.get(m.produto_id);
      if (categoriasIds.length > 0) {
        if (!prod || !categoriasIds.includes(prod.categoria_id)) {
          return false;
        }
      }
      return true;
    }).map(m => {
      const prod = produtosMap.get(m.produto_id);
      const q = Math.abs(m.quantidade);
      const custo = m.valor_unitario || (prod ? prod.custo_unitario : 0) || 0;
      const vPerda = Math.abs(getQuantidadeCustoEstoque(prod, m.quantidade)) * custo;

      totalPerdasQty += q;
      totalPerdasValor += vPerda;

      return {
        id: m.id,
        data: m.criado_em,
        criado_em: m.criado_em,
        produto_nome: m.produto_nome || (prod ? prod.nome : 'Produto'),
        categoria_nome: prod ? (categoriesMap.get(prod.categoria_id) || prod.categoria || 'Sem Categoria') : 'Sem Categoria',
        quantidade: q,
        quantidade_perdida: q,
        custo_unitario: custo,
        valor_total: vPerda,
        motivo: m.motivo || '',
        usuario_nome: m.usuario_nome || 'Sistema',
        unidade_medida: prod ? (prod.unidade_medida || 'un') : 'un',
        quantidade_por_unidade: prod ? (prod.quantidade_por_unidade || 0) : 0,
        quantidade_por_embalagem: prod ? (prod.quantidade_por_unidade || 0) : 0,
        unidade_medida_insumo: prod ? (prod.unidade_medida_insumo || '') : ''
      };
    });

    res.json({
      perdas: filtradas,
      totais: {
        total_itens: filtradas.length,
        total_quantidade: totalPerdasQty,
        total_valor: totalPerdasValor
      }
    });
  } catch (error) {
    console.error('PERDAS QUEBRAS ERROR:', error.message);
    res.status(500).json({ detail: error.message });
    console.log('Finished rendering perdas quebras.');
  }
};

// Os filtros não dependem de acesso aos cadastros completos.
export async function filtrosEntradas(req, res) {
  try {
    const opcoes = { attributes: ['id', 'nome'], where: { deletado: 'N' }, order: [['nome', 'ASC']], raw: true };
    const [produtos, categorias] = await Promise.all([
      getProdutoModel().findAll({ ...opcoes }),
      getCategoriaModel().findAll({ ...opcoes })
    ]);
    res.json({ produtos, categorias });
  } catch {
    res.status(500).json({ detail: 'Não foi possível carregar os filtros das entradas.' });
  }
}

const relatorioEstoqueEntradas = async (req, res) => {
  const { data_inicio, data_fim, fornecedor_id, produto_id, categorias, numero_nota } = req.query;
  try {
    const { getEntradaEstoqueModel } = await import('../models/EntradaEstoque.js');
    const { getEntradaEstoqueItemModel } = await import('../models/EntradaEstoqueItem.js');
    const { getMovimentacaoEstoqueModel } = await import('../models/MovimentacaoEstoque.js');
    const { getCategoriaModel } = await import('../models/Categoria.js');

    const where = {};
    if (numero_nota != null && typeof numero_nota !== 'string') {
      return res.status(400).json({ detail: 'Informe um único número de nota fiscal.' });
    }
    if (numero_nota?.trim()) where.numero_nota = numero_nota.trim();
    if (data_inicio && data_fim) {
      where[Op.or] = [
        { data_entrada: { [Op.between]: [data_inicio, data_fim] } },
        { data_entrada: '', criado_em: agendaPeriod(data_inicio, data_fim) }
      ];
    }
    if (fornecedor_id && fornecedor_id !== 'todos') {
      where.fornecedor_id = fornecedor_id;
    }

    const entradas = await getEntradaEstoqueModel().findAll({
      where,
      raw: true, order: [['data_entrada', 'DESC'], ['criado_em', 'DESC'], ['id', 'ASC']]
    });

    // O nome histórico pode coincidir entre fornecedores diferentes.
    const { getFornecedorModel } = await import('../models/Fornecedor.js');
    const ids = [...new Set(entradas.map(e => e.fornecedor_id).filter(Boolean))];
    const fornecedores = ids.length ? await getFornecedorModel().findAll({
      attributes: ['id', 'cpf_cnpj'],
      where: { id: { [Op.in]: ids } },
      raw: true
    }) : [];
    const documentos = new Map(fornecedores.map(f => [f.id, f.cpf_cnpj?.trim() || null]));

    const entradaIds = entradas.map(e => e.id);
    // Indicador histórico de geração, independente de pagamento ou baixa posterior.
    const contas = entradaIds.length ? await getDespesaModel().findAll({
      attributes: ['entrada_estoque_id'],
      where: { entrada_estoque_id: { [Op.in]: entradaIds } },
      group: ['entrada_estoque_id'],
      raw: true
    }) : [];
    const notasComConta = new Set(contas.map(conta => conta.entrada_estoque_id));

    let itensWhere = {};
    if (entradaIds.length > 0) {
      itensWhere.entrada_estoque_id = { [Op.in]: entradaIds };
    }
    if (produto_id && produto_id !== 'todos') {
      itensWhere.produto_id = produto_id;
    }

    const itensList = entradaIds.length > 0 
      ? await getEntradaEstoqueItemModel().findAll({ where: itensWhere, raw: true, order: [['createdAt', 'ASC'], ['id', 'ASC']] })
      : [];

    const itensMap = new Map();
    for (const item of itensList) {
      if (!itensMap.has(item.entrada_estoque_id)) {
        itensMap.set(item.entrada_estoque_id, []);
      }
      itensMap.get(item.entrada_estoque_id).push(item);
    }

    const semResponsavel = entradas.filter(e => !e.usuario_nome).map(e => e.id);
    const movList = semResponsavel.length > 0
      ? await getMovimentacaoEstoqueModel().findAll({
          attributes: ['referencia_id', 'usuario_nome'], raw: true,
          where: { referencia_id: { [Op.in]: semResponsavel }, tipo: 'entrada' }
        })
      : [];
    const movUserMap = new Map();
    for (const m of movList) {
      if (m.referencia_id && m.usuario_nome && !movUserMap.has(m.referencia_id)) {
        movUserMap.set(m.referencia_id, m.usuario_nome);
      }
    }

    let categoriasIds = [];
    if (categorias && categorias !== 'todos' && categorias !== '') {
      categoriasIds = (typeof categorias === 'string' ? categorias.split(',') : categorias).filter(Boolean);
    }

    const produtosIds = [...new Set(itensList.map(item => item.produto_id))];
    const produtos = produtosIds.length ? await getProdutoModel().findAll({
      attributes: ['id', 'nome', 'unidade_medida', 'categoria', 'categoria_id'],
      where: { id: { [Op.in]: produtosIds } }, raw: true
    }) : [];
    const produtosMap = new Map(produtos.map(p => [p.id, p]));

    const idsCategorias = [...new Set(produtos.map(p => p.categoria_id).filter(Boolean))];
    const categoriesList = idsCategorias.length ? await getCategoriaModel().findAll({
      attributes: ['id', 'nome'], where: { id: { [Op.in]: idsCategorias }, deletado: 'N' }, raw: true
    }) : [];
    const categoriesMap = new Map(categoriesList.map(c => [c.id, c.nome]));

    let totalEntradasCount = 0;
    let totalItensCount = 0;
    let totalQuantidadeSum = 0;
    let totalValorSum = 0;

    const resultEntradas = [];

    for (const entrada of entradas) {
      let entryItens = itensMap.get(entrada.id) || [];

      if (categoriasIds.length > 0) {
        entryItens = entryItens.filter(item => {
          const prod = produtosMap.get(item.produto_id);
          return prod && categoriasIds.includes(prod.categoria_id);
        });
      }

      if ((produto_id && produto_id !== 'todos') || categoriasIds.length > 0) {
        if (entryItens.length === 0) continue;
      }

      const formattedItens = entryItens.map(item => {
        const prod = produtosMap.get(item.produto_id);
        const qte = item.quantidade || 0;
        const sub = item.subtotal ?? (qte * (item.valor_custo || 0));
        
        totalItensCount += 1;
        totalQuantidadeSum = Number((totalQuantidadeSum + qte).toFixed(3));

        return {
          id: item.id,
          produto_id: item.produto_id,
          produto_nome: item.produto_nome || (prod ? prod.nome : 'Produto'),
          categoria_nome: prod ? (categoriesMap.get(prod.categoria_id) || prod.categoria || 'Sem Categoria') : 'Sem Categoria',
          quantidade: qte,
          valor_custo: item.valor_custo || 0,
          subtotal: sub,
          unidade_medida: prod ? (prod.unidade_medida || 'un') : 'un'
        };
      });

      const somaItens = formattedItens.reduce((acc, i) => acc + Math.round(i.subtotal * 100), 0) / 100;
      const entryTotalValue = (produto_id && produto_id !== 'todos') || categoriasIds.length > 0
        ? somaItens
        : (entrada.valor_total || somaItens);

      totalEntradasCount += 1;
      totalValorSum = Number((totalValorSum + entryTotalValue).toFixed(2));

      const userName = entrada.usuario_nome 
        || movUserMap.get(entrada.id) 
        || 'Sistema / Não identificado';

      resultEntradas.push({
        id: entrada.id,
        data_emissao: entrada.data_emissao,
        gerou_conta_pagar: notasComConta.has(entrada.id),
        data_entrada: entrada.data_entrada,
        criado_em: entrada.criado_em,
        fornecedor_id: entrada.fornecedor_id,
        fornecedor_nome: entrada.fornecedor_nome,
        fornecedor_cpf_cnpj: documentos.get(entrada.fornecedor_id) ?? null,
        numero_nota: entrada.numero_nota,
        serie_nota: entrada.serie_nota,
        observacoes: entrada.observacoes,
        valor_total: entryTotalValue,
        usuario_id: entrada.usuario_id || null,
        usuario_nome: userName,
        itens: formattedItens
      });
    }

    res.json({
      entradas: resultEntradas,
      totais: {
        total_entradas: totalEntradasCount,
        total_itens: totalItensCount,
        total_quantidade: totalQuantidadeSum,
        total_valor: totalValorSum
      }
    });
  } catch (error) {
    console.error('RELATORIO ENTRADAS ERROR:', error.message);
    res.status(500).json({ detail: error.message });
  }
};

const relatorioVariacaoPreco = async (req, res) => {
  const { data_inicio, data_fim, fornecedor_id, produto_id, apenas_com_variacao } = req.query;
  try {
    const { getEntradaEstoqueModel } = await import('../models/EntradaEstoque.js');
    const { getEntradaEstoqueItemModel } = await import('../models/EntradaEstoqueItem.js');
    const { getProdutoModel } = await import('../models/Produto.js');

    // 1. Fetch ALL stock entries chronologically to correctly track price changes over time
    const entradas = await getEntradaEstoqueModel().findAll({
      order: [['data_entrada', 'ASC'], ['createdAt', 'ASC']]
    });

    const entradaIds = entradas.map(e => e.id);
    const entradaMap = new Map(entradas.map(e => [e.id, e]));

    // 2. Fetch all entry items
    const itensList = entradaIds.length > 0 
      ? await getEntradaEstoqueItemModel().findAll({
          where: { entrada_estoque_id: { [Op.in]: entradaIds } },
          order: [['createdAt', 'ASC'], ['id', 'ASC']]
        })
      : [];

    const produtos = await getProdutoModel().findAll();
    const produtosMap = new Map(produtos.map(p => [p.id, p]));

    // Map to keep track of the latest unit cost per product
    const lastCostMap = new Map();

    const allAnalysedItems = [];

    // Chronologically process each entry and its items
    for (const item of itensList) {
      const entrada = entradaMap.get(item.entrada_estoque_id);
      if (!entrada) continue;

      const prod = produtosMap.get(item.produto_id);
      const custoAtual = Number(item.valor_custo || 0);

      const previousRecord = lastCostMap.get(item.produto_id);
      const ultimoCusto = previousRecord ? previousRecord.valor_custo : null;

      let variacaoValor = 0;
      let variacaoPercentual = 0;
      let tendencia = 'inicial';

      if (ultimoCusto !== null) {
        variacaoValor = Number((custoAtual - ultimoCusto).toFixed(2));
        variacaoPercentual = ultimoCusto > 0 
          ? Number((((custoAtual - ultimoCusto) / ultimoCusto) * 100).toFixed(2)) 
          : 0;

        if (variacaoValor > 0) tendencia = 'aumento';
        else if (variacaoValor < 0) tendencia = 'reducao';
        else tendencia = 'mantido';
      }

      // Update tracker map
      lastCostMap.set(item.produto_id, {
        valor_custo: custoAtual,
        data_entrada: entrada.data_entrada,
        fornecedor_nome: entrada.fornecedor_nome
      });

      const itemRecord = {
        id: item.id,
        entrada_id: entrada.id,
        produto_id: item.produto_id,
        produto_nome: item.produto_nome || (prod ? prod.nome : 'Produto'),
        unidade_medida: prod ? (prod.unidade_medida || 'un') : 'un',
        fornecedor_id: entrada.fornecedor_id || null,
        fornecedor_nome: entrada.fornecedor_nome,
        data_entrada: entrada.data_entrada,
        numero_nota: entrada.numero_nota || '',
        serie_nota: entrada.serie_nota || '',
        quantidade: Number(item.quantidade || 0),
        subtotal: Number(item.subtotal || 0),
        custo_unitario: custoAtual,
        ultimo_custo_unitario: ultimoCusto,
        ultimo_fornecedor_nome: previousRecord ? previousRecord.fornecedor_nome : null,
        ultima_data_entrada: previousRecord ? previousRecord.data_entrada : null,
        variacao_valor: variacaoValor,
        variacao_percentual: variacaoPercentual,
        tendencia: tendencia
      };

      allAnalysedItems.push(itemRecord);
    }

    // 3. Apply user filters on the calculated list
    let filtered = allAnalysedItems;

    if (data_inicio && data_fim) {
      filtered = filtered.filter(item => item.data_entrada >= data_inicio && item.data_entrada <= data_fim);
    }

    if (fornecedor_id && fornecedor_id !== 'todos') {
      filtered = filtered.filter(item => item.fornecedor_id === fornecedor_id || item.fornecedor_nome.toLowerCase().includes(fornecedor_id.toLowerCase()));
    }

    if (produto_id && produto_id !== 'todos') {
      filtered = filtered.filter(item => item.produto_id === produto_id);
    }

    if (apenas_com_variacao === 'true' || apenas_com_variacao === true) {
      filtered = filtered.filter(item => item.tendencia === 'aumento' || item.tendencia === 'reducao');
    }

    // Order filtered result DESC (newest entries first)
    filtered.sort((a, b) => b.data_entrada.localeCompare(a.data_entrada));

    // 4. Calculate summary metrics
    const totalItens = filtered.length;
    const aumentos = filtered.filter(i => i.tendencia === 'aumento');
    const reducoes = filtered.filter(i => i.tendencia === 'reducao');
    const mantidos = filtered.filter(i => i.tendencia === 'mantido');
    const iniciais = filtered.filter(i => i.tendencia === 'inicial');

    const itensComComparacao = filtered.filter(i => i.ultimo_custo_unitario !== null);
    const variacaoMediaPercentual = itensComComparacao.length > 0
      ? Number((itensComComparacao.reduce((acc, i) => acc + i.variacao_percentual, 0) / itensComComparacao.length).toFixed(2))
      : 0;

    let maiorAumento = 0;
    if (aumentos.length > 0) {
      maiorAumento = Math.max(...aumentos.map(i => i.variacao_percentual));
    }

    let maiorReducao = 0;
    if (reducoes.length > 0) {
      maiorReducao = Math.min(...reducoes.map(i => i.variacao_percentual));
    }

    res.json({
      registros: filtered,
      resumo: {
        total_registros: totalItens,
        qtd_aumento: aumentos.length,
        qtd_reducao: reducoes.length,
        qtd_mantido: mantidos.length,
        qtd_inicial: iniciais.length,
        variacao_media_percentual: variacaoMediaPercentual,
        maior_aumento_percentual: maiorAumento,
        maior_reducao_percentual: maiorReducao
      }
    });
  } catch (error) {
    console.error('RELATORIO VARIACAO PRECO ERROR:', error.message);
    res.status(500).json({ detail: error.message });
  }
};

const relatorioCartoes = async (req, res) => {
  const { data_inicio, data_fim, adquirente_id, cartao_tipo, forma_pagamento } = req.query;

  if (!data_inicio || !data_fim) {
    return res.status(400).json({ detail: 'Defina o período de datas (data_inicio e data_fim)' });
  }

  try {
    const { getAdquirenteModel } = await import('../models/Adquirente.js');
    const { getTaxaCartaoModel } = await import('../models/TaxaCartao.js');

    // Carregar catálogos auxiliares
    const adquirentes = await getAdquirenteModel().findAll();
    const adqMap = new Map(adquirentes.map(a => [a.id, a.descricao]));

    const rates = await getTaxaCartaoModel().findAll({ where: { deletado: 'N' } });
    const rateDescMap = new Map(rates.map(r => [r.forma_pagamento, r.descricao]));

    // 1. Fetch payments that are card payments in the period
    const payments = await getPagamentoModel().findAll({
      where: {
        data_hora: agendaPeriod(data_inicio, data_fim),
        deletado: 'N',
        [Op.or]: [
          { cartao_tipo: { [Op.not]: null } },
          { forma_pagamento: { [Op.in]: ['cartao_credito', 'cartao_debito'] } }
        ]
      },
      order: [['data_hora', 'DESC']]
    });

    // 2. Fetch related Agendamentos and Vendas to map their sequential identifiers
    const agendamentoIds = [...new Set(payments.map(p => p.agendamento_id).filter(Boolean))];
    const vendaDiretaIds = [...new Set(payments.map(p => p.venda_direta_id).filter(Boolean))];

    let agendamentoMap = new Map();
    if (agendamentoIds.length > 0) {
      const agendamentos = await getAgendamentoModel().findAll({
        attributes: ['id', 'numero'],
        where: { id: { [Op.in]: agendamentoIds } }
      });
      agendamentos.forEach(a => {
        if (a.numero !== null && a.numero !== undefined) {
          agendamentoMap.set(a.id, a.numero);
        }
      });
    }

    let vendaDiretaMap = new Map();
    if (vendaDiretaIds.length > 0) {
      const vendas = await getVendaDiretaModel().findAll({
        attributes: ['id', 'numero_venda'],
        where: { id: { [Op.in]: vendaDiretaIds } }
      });
      vendas.forEach(v => {
        if (v.numero_venda !== null && v.numero_venda !== undefined) {
          vendaDiretaMap.set(v.id, v.numero_venda);
        }
      });
    }

    // 3. Map and apply defaults/fallbacks for legacy payments
    let mapped = payments.map(p => {
      const feeInfo = calculatePaymentFee(p, rates);

      let tipo = p.cartao_tipo;
      let adqId = p.adquirente_id || null;
      let parcelas = p.cartao_parcelas;
      let percentual = feeInfo.taxa_percentual;
      let taxaValor = feeInfo.taxa_valor;
      let liquido = p.valor_liquido !== null ? Number(p.valor_liquido) : Number((p.valor - taxaValor).toFixed(2));
      let dataPrevista = p.data_recebimento_prevista;

      // Se for pagamento legado sem metadados salvos
      if (!tipo) {
        const rate = rates.find(r => r.forma_pagamento === p.forma_pagamento);
        tipo = rate?.tipo_cartao || (p.forma_pagamento === 'cartao_credito' ? 'credito' : 'debito');
        parcelas = tipo === 'credito' ? 1 : null;

        const dias = rate ? (rate.dias_recebimento || 0) : 0;
        const prevDate = new Date(p.data_hora);
        prevDate.setDate(prevDate.getDate() + dias);
        dataPrevista = prevDate;
      }

      const adqNome = adqId ? (adqMap.get(adqId) || 'Não identificada') : 'Sem Adquirente';
      const labelForma = rateDescMap.get(p.forma_pagamento) || (p.forma_pagamento === 'cartao_credito' ? 'Cartão Crédito' : p.forma_pagamento === 'cartao_debito' ? 'Cartão Débito' : p.forma_pagamento);

      let origemIdentificador = null;
      if (p.agendamento_id && agendamentoMap.has(p.agendamento_id)) {
        const num = agendamentoMap.get(p.agendamento_id);
        origemIdentificador = `${String(num).padStart(6, '0')} | S`;
      } else if (p.venda_direta_id && vendaDiretaMap.has(p.venda_direta_id)) {
        const num = vendaDiretaMap.get(p.venda_direta_id);
        origemIdentificador = `${String(num).padStart(6, '0')} | V`;
      }

      return {
        id: p.id,
        data_venda: p.data_hora,
        forma_pagamento: p.forma_pagamento,
        forma_pagamento_label: labelForma,
        tipo_cartao: tipo,
        adquirente_id: adqId,
        adquirente_nome: adqNome,
        parcelas: parcelas,
        taxa_percentual: percentual,
        taxa_valor: taxaValor,
        valor_bruto: Number(p.valor),
        valor_liquido: liquido,
        data_recebimento_prevista: dataPrevista,
        bandeira: p.cartao_bandeira || null,
        origem_identificador: origemIdentificador
      };
    });

    // 3. Aplicar filtros dinâmicos solicitados
    if (adquirente_id && adquirente_id !== 'todos') {
      if (adquirente_id === 'sem_adquirente') {
        mapped = mapped.filter(item => item.adquirente_id === null);
      } else {
        mapped = mapped.filter(item => item.adquirente_id === adquirente_id);
      }
    }

    if (cartao_tipo && cartao_tipo !== 'todos') {
      mapped = mapped.filter(item => item.tipo_cartao === cartao_tipo);
    }

    if (forma_pagamento && forma_pagamento !== 'todos') {
      mapped = mapped.filter(item => item.forma_pagamento === forma_pagamento);
    }

    // 4. Calcular consolidados
    const totais = mapped.reduce((acc, item) => {
      acc.bruto += item.valor_bruto;
      acc.taxa += item.taxa_valor;
      acc.liquido += item.valor_liquido;
      return acc;
    }, { bruto: 0, taxa: 0, liquido: 0 });

    totais.bruto = Number(totais.bruto.toFixed(2));
    totais.taxa = Number(totais.taxa.toFixed(2));
    totais.liquido = Number(totais.liquido.toFixed(2));

    // 5. Agrupado por adquirente (para o relatório comparativo de custos)
    const porAdquirenteObj = {};
    mapped.forEach(item => {
      const nome = item.adquirente_nome;
      if (!porAdquirenteObj[nome]) {
        porAdquirenteObj[nome] = { adquirente: nome, bruto: 0, taxas: 0, liquido: 0 };
      }
      porAdquirenteObj[nome].bruto += item.valor_bruto;
      porAdquirenteObj[nome].taxas += item.taxa_valor;
      porAdquirenteObj[nome].liquido += item.valor_liquido;
    });

    const porAdquirente = Object.values(porAdquirenteObj).map(adq => ({
      adquirente: adq.adquirente,
      bruto: Number(adq.bruto.toFixed(2)),
      taxas: Number(adq.taxas.toFixed(2)),
      liquido: Number(adq.liquido.toFixed(2))
    })).sort((a, b) => b.bruto - a.bruto);

    res.json({
      transacoes: mapped,
      totais,
      por_adquirente: porAdquirente
    });
  } catch (error) {
    res.status(500).json({ detail: error.message });
  }
};

const relatorioAgendamentosCancelados = async (req, res) => {
  const { data_inicio, data_fim, cliente_id } = req.query;
  try {
    const where = {
      status: 'cancelado',
      deletado: 'N'
    };

    if (data_inicio && data_fim) {
      where.cancelado_em = agendaPeriod(data_inicio, data_fim);
    }

    if (cliente_id && cliente_id !== 'todos') {
      where.cliente_id = cliente_id;
    }

    const agendamentos = await getAgendamentoModel().findAll({
      where,
      order: [['cancelado_em', 'DESC']]
    });

    res.json(agendamentos);
  } catch (error) {
    res.status(500).json({ detail: error.message });
  }
};

const relatorioFaturamentoDiario = async (req, res, mensal = false) => {
  const { data_inicio, data_fim } = req.query;
  if (!validDrePeriod(data_inicio, data_fim)) {
    return res.status(400).json({ detail: 'Informe um período válido.' });
  }

  try {
    const range = agendaPeriod(data_inicio, data_fim);
    const [agendamentos, vendas] = await Promise.all([
      getAgendamentoModel().findAll({
        attributes: ['data_hora', 'cliente_id', 'valor_pago', 'valor_total'],
        where: { data_hora: range, status: 'concluido', deletado: 'N' }
      }),
      getVendaDiretaModel().findAll({
        attributes: ['data_venda', 'valor_pago', 'valor_total'],
        where: { data_venda: range, status: { [Op.ne]: 'cancelado' }, deletado: 'N' }
      })
    ]);

    const byDate = new Map();
    const ensureDay = (date) => {
      if (!byDate.has(date)) byDate.set(date, { data: date, clientes: new Set(), valor_servicos: 0, valor_produtos: 0 });
      return byDate.get(date);
    };


    agendamentos.forEach((ag) => {
      const day = ensureDay(toAgendaDate(ag.data_hora));
      if (ag.cliente_id) day.clientes.add(ag.cliente_id);
      day.valor_servicos += Number(ag.valor_pago || ag.valor_total || 0);
    });
    vendas.forEach((venda) => {
      const day = ensureDay(toAgendaDate(venda.data_venda));
      day.valor_produtos += Number(venda.valor_pago || venda.valor_total || 0);
    });

    const dias = [];
    for (let date = new Date(`${data_inicio}T12:00:00Z`), last = new Date(`${data_fim}T12:00:00Z`); date <= last; date.setUTCDate(date.getUTCDate() + 1)) {
      const key = date.toISOString().slice(0, 10);
      const day = ensureDay(key);
      const frequencia = day.clientes.size;
      const valor_servicos = Number(day.valor_servicos.toFixed(2));
      const valor_produtos = Number(day.valor_produtos.toFixed(2));
      const total = Number((valor_servicos + valor_produtos).toFixed(2));
      dias.push({ data: key, frequencia, valor_servicos, valor_produtos, total, media: frequencia ? Math.round(Math.round(total * 100) / frequencia) / 100 : 0 });
    }

    const totais = dias.reduce((acc, day) => ({
      frequencia: acc.frequencia + day.frequencia,
      valor_servicos: Number((acc.valor_servicos + day.valor_servicos).toFixed(2)),
      valor_produtos: Number((acc.valor_produtos + day.valor_produtos).toFixed(2)),
      total: Number((acc.total + day.total).toFixed(2))
    }), { frequencia: 0, valor_servicos: 0, valor_produtos: 0, total: 0 });
    totais.media = totais.frequencia ? Math.round(Math.round(totais.total * 100) / totais.frequencia) / 100 : 0;
    if (mensal === true) {
      const meses = new Map();
      for (const dia of dias) {
        const data = dia.data.slice(0, 7) + '-01';
        const mes = meses.get(data) || { data, frequencia: 0, valor_servicos: 0, valor_produtos: 0 };
        mes.frequencia += dia.frequencia;
        mes.valor_servicos = Number((mes.valor_servicos + dia.valor_servicos).toFixed(2));
        mes.valor_produtos = Number((mes.valor_produtos + dia.valor_produtos).toFixed(2));
        meses.set(data, mes);
      }
      return res.json({ meses: [...meses.values()], totais });
    }
    return res.json({ dias, totais });
  } catch (error) {
    return res.status(500).json({ detail: error.message });
  }
};

export {
  dashboard,
  dashboardDetail,
  relatorioCaixa,
  relatorioDre,
  relatorioProdutos,
  relatorioServicos,
  relatorioComparativoDesempenho,
  relatorioResultadoOperacional,
  relatorioEstoque,
  relatorioMovimentacaoEstoque,
  relatorioEstoqueAbaixoMinimo,
  relatorioEstoqueSemEstoque,
  relatorioEstoqueValorizacao,
  relatorioEstoqueConsumoInsumos,
  relatorioEstoqueMaisMovimentados,
  relatorioEstoqueSemMovimentacao,
  relatorioEstoqueHistoricoAjustes,
  relatorioEstoqueInventario,
  relatorioEstoquePerdasQuebras,
  relatorioEstoqueEntradas,
  relatorioVariacaoPreco,
  relatorioCartoes,
  relatorioAgendamentosCancelados,
  relatorioFaturamentoDiario
};

