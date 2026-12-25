import assert from 'node:assert/strict';
import { after, before, mock, test } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { Sequelize } from 'sequelize';

const db = new Sequelize('sqlite::memory:', { logging: false });
mock.module('../src/config/db.js', { namedExports: { sequelize: db } });
mock.module('../src/modules/whatsapp/whatsapp.service.js', {
  namedExports: { getConfig: async () => ({ massa_intervalo_min: 1, massa_intervalo_max: 1 }) }
});
mock.module('../src/modules/whatsapp/local-client.js', {
  namedExports: { getLocalClientStatus: () => ({ status: 'disconnected' }) }
});

const disparos = [];
let antesDeConfirmar;
mock.module('../src/modules/whatsapp/provider/whatsapp.provider.js', {
  defaultExport: {
    async sendMessage(telefone, mensagem, config, midia) {
      disparos.push({ telefone, mensagem, midia });
      await antesDeConfirmar?.();
      return { success: true };
    }
  }
});

const {
  cancelarCampanha, createCampanha, editarCampanha, executarCampanha,
  getCampanha, listDestinatariosPeriodo, listarDestinatarios, pausarCampanha, processarCampanhasAgendadas, retomarCampanha
} = await import('../src/modules/whatsapp/campanha.service.js');
const { getAgendamentoModel } = await import('../src/models/Agendamento.js');
const { getClienteModel } = await import('../src/models/Cliente.js');
const { getWhatsappCampanhaModel } = await import('../src/models/WhatsappCampanha.js');
const { getWhatsappCampanhaEnvioModel } = await import('../src/models/WhatsappCampanhaEnvio.js');

before(async () => {
  await getClienteModel().sync();
  await getAgendamentoModel().sync();
  await getWhatsappCampanhaModel().sync();
  await getWhatsappCampanhaEnvioModel().sync();
  await getClienteModel().bulkCreate([
    { id: 'ana', nome: 'Ana', telefone: '81912340001', deletado: 'N' },
    { id: 'bia', nome: 'Bia', telefone: '81912340002', deletado: 'N' },
    { id: 'bia-copia', nome: 'Bia duplicada', telefone: '+55 (81) 91234-0002', deletado: 'N' },
    { id: 'carla', nome: 'Carla', telefone: '81912340003', deletado: 'N' },
    { id: 'excluida', nome: 'Excluída', telefone: '81912340004', deletado: 'S' },
    { id: 'sem-telefone', nome: 'Sem telefone', telefone: '   ', deletado: 'N' }
  ]);
});

test('segmenta os dois públicos por atendimentos concluídos e preserva a seleção no envio', async () => {
  await getAgendamentoModel().bulkCreate([
    { cliente_id: 'ana', status: 'concluido', deletado: 'N', data_hora: new Date('2026-12-01T03:00:00Z') },
    { cliente_id: 'ana', status: 'concluido', deletado: 'N', data_hora: new Date('2026-12-03T02:59:59Z') },
    { cliente_id: 'bia', status: 'concluido', deletado: 'N', data_hora: new Date('2026-12-03T03:00:00Z') },
    { cliente_id: 'bia', status: 'cancelado', deletado: 'N', data_hora: new Date('2026-12-01T12:00:00Z') },
    { cliente_id: 'carla', status: 'concluido', deletado: 'S', data_hora: new Date('2026-12-01T12:00:00Z') }
  ]);
  const periodo = { data_inicial: '2026-12-01', data_final: '2026-12-02' };
  const inativas = { ...periodo, filtro: 'nao_atendidas' };

  for (const filtro of [{}, { filtro: 'atendidas' }]) {
    const atendidas = await listDestinatariosPeriodo({ ...periodo, ...filtro });
    assert.deepEqual(atendidas.map(cliente => cliente.id), ['ana']);
  }
  const naoAtendidas = await listDestinatariosPeriodo(inativas);
  assert.deepEqual(naoAtendidas.map(cliente => cliente.id), ['bia', 'carla']);
  const periodoVazio = await listDestinatariosPeriodo({
    ...inativas, data_inicial: '2026-11-01', data_final: '2026-11-30'
  });
  assert.deepEqual(periodoVazio.map(cliente => cliente.id), ['ana', 'bia', 'carla']);
  await assert.rejects(listDestinatariosPeriodo({ ...periodo, filtro: 'outro' }), /filtro de atendimento válido/);
  await assert.rejects(listDestinatariosPeriodo({ ...inativas, data_final: '2026-11-30' }), /período de atendimento válido/);

  const criada = await createCampanha({
    mensagem: 'Olá {nome}',
    agendado_para: new Date(Date.now() + 86400000),
    cliente_ids: ['ana', 'bia', 'bia', 'bia-copia'],
    periodo_atendimento: inativas
  });
  const { envios } = await getCampanha(criada.id);
  assert.equal(criada.total_clientes, 1);
  assert.deepEqual(envios.map(envio => envio.cliente_id), ['bia']);
});

test('seleção geral deduplica por telefone e recusa agendamento vencido ou inválido', async () => {
  const clientes = await listarDestinatarios();
  assert.deepEqual(clientes.map(cliente => cliente.id), ['ana', 'bia', 'carla']);
  const dados = { mensagem: 'Olá', cliente_ids: ['bia', 'bia-copia', 'sem-telefone'] };
  for (const horario of ['texto inválido', '', '2099-02-30T10:00', new Date(Date.now() - 1000)]) {
    await assert.rejects(createCampanha({ ...dados, agendado_para: horario }), /data e hora válidas no futuro/);
  }
  await assert.rejects(createCampanha({ ...dados, cliente_ids: 'bia' }), /seleção de clientes válida/);
  const campanha = await createCampanha({ ...dados, agendado_para: new Date(Date.now() + 86400000) });
  assert.equal(campanha.total_clientes, 1);
  assert.equal((await getCampanha(campanha.id)).envios[0].cliente_id, 'bia');
});
after(async () => db.close());

// Aguarda o avanço do worker sem concorrer com transações no SQLite em memória.
async function aguardarCampanha(id, condicao) {
  const limite = Date.now() + 5000;
  while (Date.now() < limite) {
    const detalhe = await getCampanha(id);
    if (condicao(detalhe.campanha)) return detalhe;
    await setTimeout(20);
  }
  assert.fail('Campanha não atingiu o estado esperado.');
}

test('pausa envio imediato em curso e retoma apenas a pendência com o conteúdo editado', { timeout: 8000 }, async () => {
  const iniciou = Promise.withResolvers();
  const finalizarPrimeiro = Promise.withResolvers();
  antesDeConfirmar = () => {
    iniciou.resolve();
    return finalizarPrimeiro.promise;
  };
  const criada = await createCampanha({ mensagem: 'Olá {nome}', cliente_ids: ['ana', 'bia'] });
  await iniciou.promise;
  try {
    await executarCampanha(criada.id);
    await assert.rejects(editarCampanha(criada.id, { mensagem: 'Inválida' }), /agendadas ou pausadas/);
    await pausarCampanha(criada.id);
    await editarCampanha(criada.id, {
      mensagem: 'Até logo {nome}', midia_base64: 'data:image/png;base64,AA==', midia_tipo: 'image/png'
    });
  } finally {
    antesDeConfirmar = null;
    finalizarPrimeiro.resolve();
  }
  const pausada = await aguardarCampanha(criada.id, c => c.enviados === 1);
  assert.equal(pausada.campanha.status, 'pausada');
  assert.equal(disparos.length, 1);
  assert.equal(pausada.envios.find(e => e.status === 'enviado').mensagem_enviada, disparos[0].mensagem);

  await retomarCampanha(criada.id);
  const concluida = await aguardarCampanha(criada.id, c => c.status === 'enviada');
  assert.equal(concluida.campanha.enviados, 2);
  assert.equal(disparos.length, 2);
  assert.notEqual(disparos[0].telefone, disparos[1].telefone);
  assert.match(disparos[0].mensagem, /^Olá /);
  assert.match(disparos[1].mensagem, /^Até logo /);
  assert.equal(disparos[1].midia.mediaTipo, 'image/png');
});

test('o job respeita o reagendamento e o cancelamento e usa o conteúdo atualizado', { timeout: 8000 }, async () => {
  const inicio = disparos.length;
  const amanha = new Date(Date.now() + 86400000);
  const criada = await createCampanha({ mensagem: 'Antes', agendado_para: amanha, cliente_ids: ['ana'] });
  const cancelada = await createCampanha({ mensagem: 'Cancelada', agendado_para: amanha, cliente_ids: ['bia'] });
  await cancelarCampanha(cancelada.id);

  const editada = await editarCampanha(criada.id, {
    mensagem: 'Depois {nome}', agendado_para: new Date(Date.now() + 172800000)
  });
  assert.ok(editada.agendado_para > amanha);
  await processarCampanhasAgendadas();
  assert.equal(disparos.length, inicio);
  await assert.rejects(editarCampanha(cancelada.id, { mensagem: 'Outra' }), /agendadas ou pausadas/);

  await getWhatsappCampanhaModel().update(
    { agendado_para: new Date(Date.now() - 1000) },
    { where: { id: [criada.id, cancelada.id] } }
  );
  await processarCampanhasAgendadas();
  await aguardarCampanha(criada.id, c => c.status === 'enviada');
  assert.equal(disparos.length, inicio + 1);
  assert.equal(disparos.at(-1).mensagem, 'Depois Ana');
});

test('edita destinatários pendentes sem remover o histórico nem reinscrever telefones já processados', async () => {
  const criada = await createCampanha({
    mensagem: 'Olá {nome}',
    agendado_para: new Date(Date.now() + 86400000),
    cliente_ids: ['ana', 'bia']
  });
  const { envios } = await getCampanha(criada.id);
  const enviado = envios.find(envio => envio.cliente_id === 'bia');
  const pendente = envios.find(envio => envio.cliente_id === 'ana');
  await enviado.update({ status: 'enviado', mensagem_enviada: 'Olá Bia' });
  await getWhatsappCampanhaModel().update({ status: 'pausada', enviados: 1 }, { where: { id: criada.id } });

  const edicao = await getCampanha(criada.id, true);
  assert.deepEqual(edicao.clientes.map(cliente => cliente.id), ['carla']);
  await assert.rejects(editarCampanha(criada.id, {
    destinatarios: { remover: [enviado.id] }
  }), /lista de destinatários mudou/);
  await assert.rejects(editarCampanha(criada.id, {
    destinatarios: { remover: [pendente.id], adicionar: ['excluida'] }
  }), /deixaram de ser elegíveis/);
  await editarCampanha(criada.id, {
    destinatarios: { remover: [pendente.id], adicionar: ['carla', 'carla', 'bia-copia'] }
  });

  const atualizada = await getCampanha(criada.id);
  assert.equal(atualizada.campanha.total_clientes, 2);
  assert.equal(atualizada.campanha.enviados, 1);
  assert.deepEqual(atualizada.envios.map(envio => [envio.cliente_id, envio.status]), [
    ['bia', 'enviado'], ['carla', 'pendente']
  ]);
  assert.equal(atualizada.envios[0].mensagem_enviada, 'Olá Bia');
});

test('pausa um agendamento antes do disparo e mantém o horário futuro ao retomar', async () => {
  const inicio = disparos.length;
  const horario = new Date(Date.now() + 86400000);
  const criada = await createCampanha({ mensagem: 'Olá', agendado_para: horario, cliente_ids: ['ana'] });

  assert.equal((await pausarCampanha(criada.id)).status, 'pausada');
  await getWhatsappCampanhaModel().update(
    { agendado_para: new Date(Date.now() - 1000) }, { where: { id: criada.id } }
  );
  await processarCampanhasAgendadas();
  assert.equal(disparos.length, inicio);
  assert.equal((await getCampanha(criada.id)).campanha.status, 'pausada');

  await getWhatsappCampanhaModel().update({ agendado_para: horario }, { where: { id: criada.id } });
  const retomada = await retomarCampanha(criada.id);
  assert.equal(retomada.status, 'agendada');
  assert.equal(retomada.agendado_para.getTime(), horario.getTime());
  assert.equal(disparos.length, inicio);
});

test('recupera campanha interrompida sem repetir um disparo sem confirmação', { timeout: 8000 }, async () => {
  const inicio = disparos.length;
  const criada = await createCampanha({
    mensagem: 'Recuperação {nome}',
    agendado_para: new Date(Date.now() + 86400000),
    cliente_ids: ['ana', 'bia']
  });
  const { envios } = await getCampanha(criada.id);
  const [primeiro, segundo] = envios;
  await getWhatsappCampanhaModel().update({ status: 'enviando' }, { where: { id: criada.id } });
  await db.getQueryInterface().bulkUpdate('whatsapp_campanhas_envios', {
    status: 'processando',
    mensagem_enviada: 'Tentativa anterior',
    atualizado_em: new Date(Date.now() - 16 * 60000).toISOString()
  }, { id: primeiro.id });

  await processarCampanhasAgendadas();
  const { campanha, envios: resultado } = await aguardarCampanha(criada.id, c => c.status === 'parcial');
  assert.equal(campanha.enviados, 1);
  assert.equal(campanha.falhas, 1);
  assert.equal(resultado[0].mensagem_enviada, 'Tentativa anterior');
  assert.match(resultado[0].erro, /sem confirmação/);
  assert.equal(disparos.length, inicio + 1);
  assert.equal(disparos.at(-1).telefone, segundo.telefone);
});
