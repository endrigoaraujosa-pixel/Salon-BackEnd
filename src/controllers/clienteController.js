import { avisoEmailCliente, emailClienteValido } from "../utils/emailCliente.js";
import { Op, col, fn, literal, where } from 'sequelize';
import { getClienteModel } from '../models/Cliente.js';
import { getAgendamentoModel } from '../models/Agendamento.js';
import { getVendaDiretaModel } from '../models/VendaDireta.js';
import { getPagamentoModel } from '../models/Pagamento.js';
import { getConfiguracaoSistemaModel } from '../models/ConfiguracaoSistema.js';
import { getClienteCreditoMovimentacaoModel } from '../models/ClienteCreditoMovimentacao.js';

// Acentos são removidos antes de aplicar a caixa baixa com a mesma
// collation em todos os bancos. O id desempata nomes iguais entre páginas.
const ordemClientes = [
  [literal("lower(regexp_replace(normalize(btrim(nome), NFD) COLLATE \"C\", '[\u0300-\u036f]', '', 'g'))"), 'ASC'],
  [literal('id COLLATE "C"'), 'ASC']
];

const listClientes = async (req, res) => {
  try {
    if (req.query.pagina !== undefined) {
      const Cliente = getClienteModel();
      const tamanho = 50;
      const pagina = Number(req.query.pagina);
      const busca = req.query.busca ?? '';
      if (!Number.isSafeInteger(pagina) || pagina < 1 || typeof busca !== 'string') {
        return res.status(400).json({ detail: 'Página ou busca inválida.' });
      }

      const ativos = { deletado: 'N' };
      const filtro = { ...ativos };
      if (busca) {
        // Mesma normalização da busca local. strpos trata % e _ como texto.
        const nome = literal("lower(regexp_replace(normalize(nome, NFD), '[\u0300-\u036f]', '', 'g'))");
        const termo = busca.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
        filtro[Op.or] = [
          where(fn('strpos', nome, termo), { [Op.gt]: 0 }),
          where(fn('strpos', col('telefone'), busca), { [Op.gt]: 0 })
        ];
      }
      const [total, encontrados] = await Promise.all([
        Cliente.count({ where: ativos }),
        busca ? Cliente.count({ where: filtro }) : null
      ]);
      const quantidade = encontrados ?? total;
      const atual = Math.min(pagina, Math.max(1, Math.ceil(quantidade / tamanho)));
      const clientes = quantidade ? await Cliente.findAll({
        where: filtro,
        order: ordemClientes,
        limit: tamanho,
        offset: (atual - 1) * tamanho
      }) : [];
      return res.json({ clientes, total, quantidade, pagina: atual });
    }

    // Seletores não precisam da ficha completa. A agenda também exibe a foto.
    const campos = ['id', 'nome', 'telefone'];
    const resumo = req.query.resumo;
    if (resumo === 'agenda') campos.push('foto');
    const parcial = resumo === 'agenda' || resumo === 'contato';
    const clientes = await getClienteModel().findAll({
      ...(parcial ? { attributes: campos, raw: true } : {}),
      where: { deletado: 'N' },
      order: ordemClientes
    });
    res.json(clientes);
  } catch (error) {
    res.status(500).json({ detail: error.message });
  }
};

// A confirmação de duplicidade também considera clientes fora da página atual.
export const verificarDuplicidade = async (req, res) => {
  try {
    const { id, nome, telefone } = req.body;
    const clientes = await getClienteModel().findAll({
      attributes: ['nome', 'telefone'],
      where: { deletado: 'N', ...(id ? { id: { [Op.ne]: id } } : {}) },
      raw: true
    });
    const nomeBusca = String(nome || '').trim().toLowerCase();
    const numero = String(telefone || '').replace(/\D/g, '');
    res.json({
      duplicateName: clientes.some(c => c.nome.trim().toLowerCase() === nomeBusca),
      duplicatePhone: numero ? clientes.find(c => (c.telefone || '').replace(/\D/g, '') === numero) : null
    });
  } catch (error) {
    res.status(500).json({ detail: error.message });
  }
};

const camposCadastro = ['nome', 'telefone', 'email', 'data_nascimento', 'endereco', 'observacoes', 'foto'];

// O bloqueio por empresa cobre a consulta de duplicidade e a gravação,
// inclusive quando o cadastro ainda está vazio e não há linha para bloquear.
let filaLocal = Promise.resolve();
function gravarCadastro(Cliente, gravar) {
  const db = Cliente.sequelize;
  if (db.getDialect() === 'sqlite') {
    // O banco em memória usa uma única conexão.
    const pendente = filaLocal.then(() => db.transaction(gravar));
    filaLocal = pendente.catch(() => {});
    return pendente;
  }
  return db.transaction(async transaction => {
    await db.query('SELECT pg_advisory_xact_lock(hashtext(:empresa), 1)', {
      replacements: { empresa: Cliente.getTableName().schema }, transaction
    });
    return gravar(transaction);
  });
}

async function salvarCadastro(req, res, id) {
  try {
    const dados = Object.fromEntries(camposCadastro
      .filter(campo => req.body[campo] !== undefined)
      .map(campo => [campo, req.body[campo]]));
    if (!emailClienteValido(dados.email)) {
      return res.status(400).json({ detail: avisoEmailCliente });
    }
    if (typeof dados.email === 'string') dados.email = dados.email.trim();
    if ((!id || dados.nome !== undefined) && (typeof dados.nome !== 'string' || !dados.nome.trim())) {
      return res.status(400).json({ detail: 'O preenchimento do campo Nome é obrigatório para a conclusão do cadastro.' });
    }
    if (dados.telefone != null && typeof dados.telefone !== 'string') {
      return res.status(400).json({ detail: 'Telefone inválido.' });
    }

    const Cliente = getClienteModel();
    const resultado = await gravarCadastro(Cliente, async transaction => {
      let cliente;
      if (id) {
        cliente = await Cliente.findByPk(id, { transaction, lock: transaction.LOCK.UPDATE });
        if (!cliente || cliente.deletado !== 'N') {
          return { status: 404, detail: 'Cliente não encontrado ou já excluído. Atualize a lista.' };
        }
        if (typeof req.body.updatedAt !== 'string' ||
            Date.parse(req.body.updatedAt) !== cliente.updatedAt.getTime()) {
          return { status: 409, detail: 'Este cadastro foi atualizado. Reabra a ficha para conferir os dados antes de salvar.' };
        }
      }

      const config = await getConfiguracaoSistemaModel().findOne({ transaction });
      if (!config?.permitir_cliente_duplicado && (dados.nome !== undefined || dados.telefone)) {
        const clientes = await Cliente.findAll({
          attributes: ['nome', 'telefone'],
          where: { deletado: 'N', ...(id ? { id: { [Op.ne]: id } } : {}) },
          raw: true, transaction
        });
        const nome = dados.nome?.trim().toLowerCase();
        if (nome && clientes.some(c => c.nome.trim().toLowerCase() === nome)) {
          return { status: 400, detail: 'Já existe um cliente cadastrado com esse nome.' };
        }
        const numero = (dados.telefone || '').replace(/\D/g, '');
        const duplicado = numero && clientes.find(c => (c.telefone || '').replace(/\D/g, '') === numero);
        if (duplicado) {
          return { status: 400, detail: `Já existe um cliente ativo (${duplicado.nome}) cadastrado com este número de telefone.` };
        }
      }

      const salvo = cliente
        ? await cliente.update(dados, { transaction })
        : await Cliente.create(dados, { transaction });
      return { status: cliente ? 200 : 201, salvo };
    });
    res.status(resultado.status).json(resultado.salvo ?? { detail: resultado.detail });
  } catch (error) {
    res.status(500).json({ detail: error.message });
  }
}

const createCliente = (req, res) => salvarCadastro(req, res);
const updateCliente = (req, res) => salvarCadastro(req, res, req.params.cid);

const deleteCliente = async (req, res) => {
  try {
    const hasMovements = await getClienteCreditoMovimentacaoModel().count({
      where: { cliente_id: req.params.cid }
    });

    if (hasMovements > 0) {
      return res.status(400).json({ detail: 'Não é permitido excluir clientes que possuem histórico de movimentações de crédito.' });
    }

    const cliente = await getClienteModel().findByPk(req.params.cid);
    if (cliente) {
      await cliente.update({
        deletado: 'S',
        deletado_por: req.user ? req.user.name : 'Sistema',
        deletado_em: new Date()
      });
    }
    res.json({ ok: true });
  } catch (error) {
    res.status(500).json({ detail: error.message });
  }
};

const getCliente = async (req, res) => {
  try {
    const cliente = await getClienteModel().findByPk(req.params.cid);
    if (!cliente || cliente.deletado === 'S') {
      return res.status(404).json({ detail: 'Cliente não encontrado' });
    }
    res.json(cliente);
  } catch (error) {
    res.status(500).json({ detail: error.message });
  }
};

const historicoCliente = async (req, res) => {
  try {
    const cliente = await getClienteModel().findByPk(req.params.cid);
    if (!cliente) return res.status(404).json({ detail: 'Cliente não encontrado' });

    const agendamentos = await getAgendamentoModel().findAll({
      where: { cliente_id: req.params.cid, deletado: 'N' },
      order: [['data_hora', 'DESC']],
      limit: 100
    });

    const vendas = await getVendaDiretaModel().findAll({
      where: { cliente_id: req.params.cid, deletado: 'N' },
      order: [['data_venda', 'DESC']],
      limit: 100
    });

    const agendamentoIds = agendamentos.map(a => a.id);
    const vendaIds = vendas.map(v => v.id);

    const pagamentos = await getPagamentoModel().findAll({
      where: {
        deletado: 'N',
        [Op.or]: [
          { agendamento_id: { [Op.in]: agendamentoIds } },
          { venda_direta_id: { [Op.in]: vendaIds } }
        ]
      }
    });

    const agendamentosComPagamentos = agendamentos.map(a => {
      const pags = pagamentos.filter(p => p.agendamento_id === a.id);
      return {
        ...a.toJSON(),
        pagamentos: pags
      };
    });

    const vendasComPagamentos = vendas.map(v => {
      const pags = pagamentos.filter(p => p.venda_direta_id === v.id);
      return {
        ...v.toJSON(),
        pagamentos: pags
      };
    });

    const concluidos = agendamentos.filter(a => a.status === 'concluido');
    const vendasPagas = vendas.filter(v => v.status === 'pago');
    const totalGasto = concluidos.reduce((acc, a) => acc + a.valor_total, 0) + vendasPagas.reduce((acc, v) => acc + v.valor_total, 0);

    res.json({
      cliente,
      agendamentos: agendamentosComPagamentos,
      vendas: vendasComPagamentos,
      total_gasto: totalGasto,
      total_visitas: concluidos.length
    });
  } catch (error) {
    res.status(500).json({ detail: error.message });
  }
};

const rankingClientes = async (req, res) => {
  try {
    const { startDate, endDate, limit = 10, type = 'consumo' } = req.query;
    
    const clientes = await getClienteModel().findAll({
      where: { deletado: 'N' }
    });

    const agendWhere = { deletado: 'N', status: 'concluido' };
    const vendaWhere = { deletado: 'N', status: 'pago' };

    if (startDate || endDate) {
      const dateRange = {};
      if (startDate) dateRange[Op.gte] = new Date(startDate);
      if (endDate) {
        const end = new Date(endDate);
        end.setHours(23, 59, 59, 999);
        dateRange[Op.lte] = end;
      }
      agendWhere.data_hora = dateRange;
      vendaWhere.data_venda = dateRange;
    }

    const AgendamentoModel = getAgendamentoModel();
    const VendaDiretaModel = getVendaDiretaModel();

    const agendamentos = await AgendamentoModel.findAll({
      attributes: [
        'cliente_id',
        [AgendamentoModel.sequelize.fn('SUM', AgendamentoModel.sequelize.col('valor_total')), 'total_gasto'],
        [AgendamentoModel.sequelize.fn('COUNT', AgendamentoModel.sequelize.col('id')), 'total_visitas']
      ],
      where: agendWhere,
      group: ['cliente_id'],
      raw: true
    });

    const vendas = await VendaDiretaModel.findAll({
      attributes: [
        'cliente_id',
        [VendaDiretaModel.sequelize.fn('SUM', VendaDiretaModel.sequelize.col('valor_total')), 'total_gasto']
      ],
      where: vendaWhere,
      group: ['cliente_id'],
      raw: true
    });

    const rankingMap = {};

    clientes.forEach(c => {
      rankingMap[c.id] = {
        cliente_id: c.id,
        nome: c.nome,
        telefone: c.telefone || "",
        email: c.email || "",
        total_gasto: 0,
        total_visitas: 0
      };
    });

    agendamentos.forEach(a => {
      if (rankingMap[a.cliente_id]) {
        rankingMap[a.cliente_id].total_gasto += Number(a.total_gasto || 0);
        rankingMap[a.cliente_id].total_visitas += Number(a.total_visitas || 0);
      }
    });

    vendas.forEach(v => {
      if (rankingMap[v.cliente_id]) {
        rankingMap[v.cliente_id].total_gasto += Number(v.total_gasto || 0);
      }
    });

    const rankingArray = Object.values(rankingMap);

    if (type === 'visitas') {
      rankingArray.sort((a, b) => b.total_visitas - a.total_visitas || b.total_gasto - a.total_gasto);
    } else if (type === 'todos') {
      rankingArray.sort((a, b) => a.nome.localeCompare(b.nome));
    } else {
      rankingArray.sort((a, b) => b.total_gasto - a.total_gasto || b.total_visitas - a.total_visitas);
    }

    const result = type === 'todos' ? rankingArray : rankingArray.slice(0, Number(limit));

    const ranked = result.map((item, idx) => ({
      ...item,
      posicao: idx + 1
    }));

    res.json(ranked);
  } catch (error) {
    res.status(500).json({ detail: error.message });
  }
};

export {
  listClientes,
  getCliente,
  createCliente,
  updateCliente,
  deleteCliente,
  historicoCliente,
  rankingClientes
};
