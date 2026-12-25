import { getWhatsappCampanhaModel } from '../../models/WhatsappCampanha.js';
import { getWhatsappCampanhaEnvioModel } from '../../models/WhatsappCampanhaEnvio.js';
import { getClienteModel } from '../../models/Cliente.js';
import { getAgendamentoModel } from '../../models/Agendamento.js';
import { getConfig } from './whatsapp.service.js';
import whatsappProvider from './provider/whatsapp.provider.js';
import { getLocalClientStatus } from './local-client.js';
import { Op, col, fn, where } from 'sequelize';
import { buildAgendaPeriodRange, formatAgendaDateTime, normalizeAgendaDateTime } from '../../utils/agendaDateTime.js';
import { formatPhoneNumber } from '../../utils/index.js';
import { sequelize } from '../../config/db.js';
import { tenantStorage } from '../../config/tenantContext.js';

/**
 * Lista campanhas de envio em massa com paginação.
 */
export async function listCampanhas(filters = {}) {
  const { page, limit, status, resumo } = filters;
  const pageNum = parseInt(page, 10) || 1;
  const limitNum = parseInt(limit, 10) || 20;
  const offset = (pageNum - 1) * limitNum;

  const where = {};
  if (status) where.status = status;

  const { count, rows } = await getWhatsappCampanhaModel().findAndCountAll({
    where,
    ...(resumo === '1' && { attributes: { exclude: ['midia_base64', 'mensagem'] } }),
    order: [['criado_em', 'DESC'], ['id', 'DESC']],
    limit: limitNum,
    offset
  });

  return {
    data: rows,
    total: count,
    page: pageNum,
    pages: Math.ceil(count / limitNum)
  };
}

/**
 * Busca detalhe de uma campanha com seus envios.
 */
export async function getCampanha(id, incluirClientes = false) {
  const campanha = await getWhatsappCampanhaModel().findByPk(id);
  if (!campanha) throw new Error('Campanha não encontrada.');

  const envios = await getWhatsappCampanhaEnvioModel().findAll({
    where: { campanha_id: id },
    order: [['id', 'ASC']]
  });

  if (!incluirClientes || !['agendada', 'pausada'].includes(campanha.status)) {
    return { campanha, envios };
  }

  const clientes = await buscarDestinatarios();
  const ids = new Set(envios.map(envio => envio.cliente_id));
  const telefones = new Set(envios.map(envio => chaveTelefone(envio.telefone)));
  const disponiveis = clientes.filter(cliente => !ids.has(cliente.id));
  return { campanha, envios, clientes: deduplicarDestinatarios(disponiveis, telefones) };
}

async function buscarDestinatarios(clienteIds, periodo) {
  const whereClause = {
    deletado: 'N',
    telefone: { [Op.ne]: null },
    [Op.and]: where(fn('trim', col('telefone')), { [Op.ne]: '' })
  };

  if (clienteIds !== undefined && (!Array.isArray(clienteIds) ||
      clienteIds.some(id => typeof id !== 'string' || !id.trim()))) {
    throw new Error('Informe uma seleção de clientes válida.');
  }

  if (Array.isArray(clienteIds)) {
    if (clienteIds.length === 0) {
      throw new Error('Nenhum cliente selecionado para envio.');
    }
    whereClause.id = { [Op.in]: clienteIds };
  }

  if (periodo !== undefined) {
    const { data_inicial, data_final, filtro = 'atendidas' } = periodo || {};
    if (!['atendidas', 'nao_atendidas'].includes(filtro)) {
      throw new Error('Informe um filtro de atendimento válido.');
    }
    const dataValida = data => {
      if (typeof data !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(data)) return false;
      const dia = new Date(data + 'T00:00:00Z');
      return Number.isFinite(dia.getTime()) && dia.toISOString().slice(0, 10) === data;
    };
    if (!dataValida(data_inicial) || !dataValida(data_final) || data_inicial > data_final) {
      throw new Error('Informe um período de atendimento válido.');
    }
    const { start, endExclusive } = buildAgendaPeriodRange(data_inicial, data_final);
    const atendimentos = await getAgendamentoModel().findAll({
      attributes: ['cliente_id'],
      where: {
        deletado: 'N',
        status: 'concluido',
        data_hora: { [Op.gte]: start, [Op.lt]: endExclusive },
        cliente_id: whereClause.id || { [Op.ne]: null }
      },
      group: ['cliente_id'],
      raw: true
    });
    const atendidas = atendimentos.map(a => a.cliente_id);
    if (filtro === 'atendidas') {
      if (!atendidas.length) return [];
      whereClause.id = { [Op.in]: atendidas };
    } else if (atendidas.length) {
      whereClause.id = { ...whereClause.id, [Op.notIn]: atendidas };
    }
  }

  const clientes = await getClienteModel().findAll({
    where: whereClause,
    attributes: ['id', 'nome', 'telefone'],
    order: [['nome', 'ASC'], ['id', 'ASC']]
  });
  return clientes.filter(cliente => formatPhoneNumber(cliente.telefone));
}

function chaveTelefone(telefone) {
  return formatPhoneNumber(telefone) || telefone.trim();
}

function deduplicarDestinatarios(clientes, telefones = new Set()) {
  return clientes.filter(cliente => {
    const telefone = chaveTelefone(cliente.telefone);
    if (telefones.has(telefone)) return false;
    telefones.add(telefone);
    return true;
  });
}

export function listDestinatariosPeriodo(periodo) {
  return listarDestinatarios(periodo);
}

export async function listarDestinatarios(periodo) {
  return deduplicarDestinatarios(await buscarDestinatarios(undefined, periodo));
}

function validarAgendamento(valor) {
  const data = normalizeAgendaDateTime(valor);
  const local = typeof valor === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(valor);
  if (!(data > new Date()) || (local && formatAgendaDateTime(data).slice(0, 16) !== valor)) {
    throw new Error('Informe uma data e hora válidas no futuro.');
  }
  return data;
}

/**
 * Cria uma nova campanha de mensagem em massa.
 * Sem agendamento, dispara imediatamente em background.
 */
export async function createCampanha(data, usuarioNome) {
  const { titulo, mensagem, agendado_para, midia_base64, midia_nome, midia_tipo, cliente_ids, periodo_atendimento } = data;

  if (typeof mensagem !== 'string' || !mensagem.trim()) {
    throw new Error('A mensagem não pode estar vazia.');
  }

  const dataAgendamento = agendado_para == null ? null : validarAgendamento(agendado_para);
  const clientes = deduplicarDestinatarios(await buscarDestinatarios(cliente_ids, periodo_atendimento));
  if (clientes.length === 0) {
    throw new Error(periodo_atendimento
      ? 'Nenhuma cliente elegível no período informado.'
      : 'Nenhum cliente com telefone cadastrado encontrado.');
  }

  const deveEnviarAgora = !dataAgendamento;
  const statusInicial = deveEnviarAgora ? 'enviando' : 'agendada';

  const campanha = await sequelize.transaction(async transaction => {
    // Cria a campanha
    const campanha = await getWhatsappCampanhaModel().create({
      titulo: titulo || 'Mensagem em Massa',
      mensagem: mensagem.trim(),
      status: statusInicial,
      agendado_para: dataAgendamento,
      total_clientes: clientes.length,
      enviados: 0,
      falhas: 0,
      midia_base64: midia_base64 || null,
      midia_nome: midia_nome || null,
      midia_tipo: midia_tipo || null,
      criado_por: usuarioNome || null
    }, { transaction });

    // Cria os registros de envio por cliente (pendentes)
    const enviosData = clientes.map(c => ({
      campanha_id: campanha.id,
      cliente_id: c.id,
      cliente_nome: c.nome,
      telefone: c.telefone,
      status: 'pendente'
    }));

    await getWhatsappCampanhaEnvioModel().bulkCreate(enviosData, { transaction });

    return campanha;
  });

  if (deveEnviarAgora) dispararEmBackground(campanha.id);

  return campanha;
}

function comCampanhaBloqueada(id, callback) {
  return sequelize.transaction(async transaction => {
    const campanha = await getWhatsappCampanhaModel().findByPk(id, {
      transaction,
      lock: transaction.LOCK.UPDATE
    });
    if (!campanha) throw new Error('Campanha não encontrada.');
    return callback(campanha, transaction);
  });
}

function alterarStatus(id, origem, destino, erro) {
  return comCampanhaBloqueada(id, async (campanha, transaction) => {
    if (campanha.status !== origem) throw new Error(erro);
    return campanha.update({ status: destino }, { transaction });
  });
}

export function cancelarCampanha(id) {
  return alterarStatus(id, 'agendada', 'cancelada', 'Apenas campanhas agendadas podem ser canceladas.');
}

export function pausarCampanha(id) {
  return comCampanhaBloqueada(id, (campanha, transaction) => {
    if (!['agendada', 'enviando'].includes(campanha.status)) {
      throw new Error('Apenas campanhas agendadas ou em andamento podem ser pausadas.');
    }
    return campanha.update({ status: 'pausada' }, { transaction });
  });
}

export async function retomarCampanha(id) {
  const campanha = await comCampanhaBloqueada(id, (campanha, transaction) => {
    if (campanha.status !== 'pausada') {
      throw new Error('Apenas campanhas pausadas podem ser retomadas.');
    }
    const status = campanha.agendado_para > new Date() ? 'agendada' : 'enviando';
    return campanha.update({ status }, { transaction });
  });
  if (campanha.status === 'enviando') dispararEmBackground(campanha.id);
  return campanha;
}

async function editarDestinatarios(campanha, destinatarios, transaction) {
  const { adicionar = [], remover = [] } = destinatarios || {};
  if (!Array.isArray(adicionar) || adicionar.some(id => typeof id !== 'string' || !id) ||
      !Array.isArray(remover) || remover.some(id => !Number.isInteger(id))) {
    throw new Error('Informe uma seleção de destinatários válida.');
  }

  const Envio = getWhatsappCampanhaEnvioModel();
  const envios = await Envio.findAll({ where: { campanha_id: campanha.id }, transaction });
  const remocoes = new Set(remover);
  const removidos = envios.filter(envio => envio.status === 'pendente' && remocoes.has(envio.id));
  if (removidos.length !== remocoes.size) {
    throw new Error('A lista de destinatários mudou. Reabra a edição para atualizar a seleção.');
  }
  const mantidos = envios.filter(envio => !remocoes.has(envio.id));
  const ids = new Set(mantidos.map(envio => envio.cliente_id));
  const telefones = new Set(mantidos.map(envio => chaveTelefone(envio.telefone)));
  const novosIds = [...new Set(adicionar)].filter(id => !ids.has(id));
  const clientes = novosIds.length ? await buscarDestinatarios(novosIds) : [];
  if (clientes.length !== novosIds.length) {
    throw new Error('Uma ou mais clientes deixaram de ser elegíveis. Reabra a edição para atualizar a seleção.');
  }

  const novosEnvios = deduplicarDestinatarios(clientes, telefones).map(cliente => ({
    campanha_id: campanha.id,
    cliente_id: cliente.id,
    cliente_nome: cliente.nome,
    telefone: cliente.telefone,
    status: 'pendente'
  }));

  if (!novosEnvios.length && !mantidos.some(envio => ['pendente', 'processando'].includes(envio.status))) {
    throw new Error('Mantenha pelo menos uma cliente para enviar.');
  }
  if (removidos.length) {
    await Envio.destroy({
      where: { campanha_id: campanha.id, status: 'pendente', id: [...remocoes] },
      transaction
    });
  }
  if (novosEnvios.length) await Envio.bulkCreate(novosEnvios, { transaction });
  return mantidos.length + novosEnvios.length;
}

export function editarCampanha(id, data = {}) {
  return comCampanhaBloqueada(id, async (campanha, transaction) => {
    if (!['agendada', 'pausada'].includes(campanha.status)) {
      throw new Error('Apenas campanhas agendadas ou pausadas podem ser editadas.');
    }

    const alteracoes = {};
    if (data.titulo !== undefined) {
      if (typeof data.titulo !== 'string') throw new Error('Informe um título válido.');
      alteracoes.titulo = data.titulo.trim() || 'Mensagem em Massa';
    }
    if (data.mensagem !== undefined) {
      if (typeof data.mensagem !== 'string' || !data.mensagem.trim()) {
        throw new Error('A mensagem não pode estar vazia.');
      }
      alteracoes.mensagem = data.mensagem.trim();
    }
    if (data.agendado_para !== undefined) {
      if (campanha.status !== 'agendada' && !(campanha.agendado_para > new Date())) {
        throw new Error('Esta campanha já chegou ao horário de envio e não pode ser reagendada.');
      }
      alteracoes.agendado_para = validarAgendamento(data.agendado_para);
    }
    if (data.midia_base64 !== undefined) {
      alteracoes.midia_base64 = data.midia_base64 || null;
      alteracoes.midia_nome = data.midia_base64 ? data.midia_nome || null : null;
      alteracoes.midia_tipo = data.midia_base64 ? data.midia_tipo || null : null;
    }
    if (data.destinatarios !== undefined) {
      alteracoes.total_clientes = await editarDestinatarios(campanha, data.destinatarios, transaction);
    }

    return campanha.update(alteracoes, { transaction });
  });
}

function dispararEmBackground(id, config) {
  setImmediate(() => executarCampanha(id, config).catch(error =>
    console.error(`[CampanhaService] Erro na campanha #${id}:`, error.message)
  ));
}

function concluirCampanha(enviados, falhas) {
  return {
    status: falhas === 0 ? 'enviada' : enviados === 0 ? 'falhou' : 'parcial',
    enviado_em: new Date()
  };
}

async function registrarResultado(campanha, envio, resultado, transaction) {
  const { success, error } = resultado;
  await envio.update({
    status: success ? 'enviado' : 'falhou',
    erro: success ? null : error || 'Erro desconhecido',
    enviado_em: success ? new Date() : null
  }, { transaction });

  const enviados = (campanha.enviados || 0) + Number(Boolean(success));
  const falhas = (campanha.falhas || 0) + Number(!success);
  const pendente = await getWhatsappCampanhaEnvioModel().findOne({
    attributes: ['id'],
    where: { campanha_id: campanha.id, status: 'pendente' },
    transaction
  });
  await campanha.update({
    enviados,
    falhas,
    ...(!pendente && concluirCampanha(enviados, falhas))
  }, { transaction });
}

const TEMPO_LIMITE_RESERVA = 15 * 60 * 1000;

async function reservarEnvio(id, intervaloMs) {
  const Envio = getWhatsappCampanhaEnvioModel();
  return comCampanhaBloqueada(id, async (campanha, transaction) => {
    if (campanha.status === 'agendada' && campanha.agendado_para <= new Date()) {
      await campanha.update({ status: 'enviando' }, { transaction });
    }
    if (campanha.status !== 'enviando') return null;

    const reservado = await Envio.findOne({
      where: { campanha_id: id, status: 'processando' },
      transaction
    });
    if (reservado) {
      if (Date.now() - reservado.atualizado_em < TEMPO_LIMITE_RESERVA) return null;
      // O provedor pode ter aceitado a mensagem antes de o processo cair.
      await registrarResultado(campanha, reservado, {
        success: false,
        error: 'Envio interrompido sem confirmação do provedor.'
      }, transaction);
      if (campanha.status !== 'enviando') return null;
    }

    const envio = await Envio.findOne({
      where: { campanha_id: id, status: 'pendente' },
      order: [['id', 'ASC']],
      transaction
    });
    if (!envio) {
      await campanha.update(concluirCampanha(campanha.enviados || 0, campanha.falhas || 0), { transaction });
      return null;
    }

    if (campanha.enviados || campanha.falhas) {
      const anterior = await Envio.findOne({
        attributes: ['atualizado_em'],
        where: { campanha_id: id, status: { [Op.in]: ['enviado', 'falhou'] } },
        order: [['atualizado_em', 'DESC']],
        transaction
      });
      const espera = anterior && anterior.atualizado_em.getTime() + intervaloMs - Date.now();
      if (espera > 0) return { espera };
    }

    const mensagem = campanha.mensagem.replace(/{nome}/g, () => envio.cliente_nome || 'Cliente');
    await envio.update({ status: 'processando', mensagem_enviada: mensagem }, { transaction });
    const midia = campanha.midia_base64 ? {
      mediaBase64: campanha.midia_base64,
      mediaNome: campanha.midia_nome,
      mediaTipo: campanha.midia_tipo
    } : null;
    return { envio, mensagem, midia };
  });
}

const campanhasEmExecucao = new Set();

export async function executarCampanha(id, configFornecida) {
  const chave = tenantStorage.getStore() + ':' + id;
  if (campanhasEmExecucao.has(chave)) return;
  campanhasEmExecucao.add(chave);
  try {
    const config = configFornecida ?? await getConfig();
    const min = Math.max(1, config.massa_intervalo_min ?? 3);
    const max = Math.max(min, config.massa_intervalo_max ?? 8);
    while (true) {
      const intervaloMs = Math.round((min + Math.random() * (max - min)) * 1000);
      let reserva = await reservarEnvio(id, intervaloMs);
      while (reserva?.espera > 0) {
        await new Promise(resolve => setTimeout(resolve, reserva.espera));
        reserva = await reservarEnvio(id, intervaloMs);
      }
      if (!reserva) return;

      const { envio, mensagem, midia } = reserva;
      let resultado;
      try {
        resultado = await whatsappProvider.sendMessage(envio.telefone, mensagem, config, midia);
      } catch (error) {
        resultado = { success: false, error: error.message || 'Erro inesperado' };
      }
      await comCampanhaBloqueada(id, async (campanha, transaction) => {
        await envio.reload({ transaction });
        if (envio.status === 'processando') {
          await registrarResultado(campanha, envio, resultado, transaction);
        }
      });
    }
  } finally {
    campanhasEmExecucao.delete(chave);
  }
}

export async function processarCampanhasAgendadas({ somenteLocal = false } = {}) {
  const campanhas = await getWhatsappCampanhaModel().findAll({
    attributes: ['id'],
    where: {
      [Op.or]: [
        { status: 'agendada', agendado_para: { [Op.lte]: new Date() } },
        { status: 'enviando' }
      ]
    }
  });

  if (!campanhas.length) return;
  const config = await getConfig();
  const local = config.api_url === 'local' || config.instancia === 'local';
  if (somenteLocal && !local) return;
  // O cliente WhatsApp Web pertence ao processo que abriu a sessão.
  if (local && getLocalClientStatus().status !== 'ready') return;

  for (const campanha of campanhas) dispararEmBackground(campanha.id, config);
}

/**
 * Busca e envia campanhas pendentes iterando sobre todos os schemas ativos.
 */
export async function processAllTenantsCampanhas(opcoes = {}) {
  if (opcoes.somenteLocal && getLocalClientStatus().status !== 'ready') return;
  try {
    const results = await sequelize.query(`
      SELECT schema_name 
      FROM information_schema.schemata 
      WHERE schema_name NOT IN ('information_schema', 'pg_catalog', 'pg_toast') 
        AND schema_name NOT LIKE 'pg_temp_%' 
        AND schema_name NOT LIKE 'pg_toast_temp_%'
        AND schema_name LIKE 'company_%';
    `, { type: sequelize.QueryTypes.SELECT });

    const schemas = results.map(row => row.schema_name);

    for (const schema of schemas) {
      try {
        await tenantStorage.run(schema, () => processarCampanhasAgendadas(opcoes));
      } catch (error) {
        console.error(`[CampanhaService] Erro ao processar campanhas no schema ${schema}:`, error.message);
      }
    }
  } catch (error) {
    console.error('[CampanhaService] Erro ao processar campanhas nos schemas:', error);
  }
}

/**
 * Inicializa a execução do job em intervalos regulares.
 */
export function startCampanhasJob(opcoes = {}) {
  console.log('[CampanhaService] Agendando rotina de verificação de campanhas a cada 1 minuto.');
  processAllTenantsCampanhas(opcoes);
  setInterval(() => processAllTenantsCampanhas(opcoes), 60000);
}
