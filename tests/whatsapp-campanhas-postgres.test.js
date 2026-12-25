import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mock, test } from 'node:test';
import { Sequelize } from 'sequelize';

test('PostgreSQL serializa reservas de workers independentes e mantém os resultados', {
  skip: !process.env.CAMPANHAS_TEST_POSTGRES,
  timeout: 15000
}, async () => {
  const db = new Sequelize(process.env.CAMPANHAS_TEST_POSTGRES, { logging: false });
  const schema = 'test_campanhas_' + randomUUID().replaceAll('-', '');
  mock.module('../src/config/db.js', { namedExports: { sequelize: db } });
  mock.module('../src/modules/whatsapp/local-client.js', {
    namedExports: { getLocalClientStatus: () => ({ status: 'disconnected' }) }
  });
  mock.module('../src/modules/whatsapp/whatsapp.service.js', {
    namedExports: { getConfig: async () => ({ massa_intervalo_min: 1, massa_intervalo_max: 1 }) }
  });
  const iniciou = Promise.withResolvers();
  const confirmar = Promise.withResolvers();
  const disparos = [];
  mock.module('../src/modules/whatsapp/provider/whatsapp.provider.js', {
    defaultExport: {
      async sendMessage(telefone) {
        disparos.push(telefone);
        if (disparos.length === 1) {
          iniciou.resolve();
          await confirmar.promise;
          return { success: true };
        }
        throw new Error('Falha simulada no provedor');
      }
    }
  });
  try {
    await db.createSchema(schema);
    const { tenantStorage } = await import('../src/config/tenantContext.js');
    const { getClienteModel } = await import('../src/models/Cliente.js');
    const { getWhatsappCampanhaModel } = await import('../src/models/WhatsappCampanha.js');
    const { getWhatsappCampanhaEnvioModel } = await import('../src/models/WhatsappCampanhaEnvio.js');
    const workerA = await import('../src/modules/whatsapp/campanha.service.js?worker=a');
    const workerB = await import('../src/modules/whatsapp/campanha.service.js?worker=b');
    await tenantStorage.run(schema, async () => {
      await getClienteModel().sync();
      await getWhatsappCampanhaModel().sync();
      await getWhatsappCampanhaEnvioModel().sync();
      await getClienteModel().bulkCreate([
        { id: 'ana', nome: 'Ana', telefone: '81912340001', deletado: 'N' },
        { id: 'bia', nome: 'Bia', telefone: '81912340002', deletado: 'N' }
      ]);
      const campanha = await workerA.createCampanha({
        mensagem: 'Olá {nome}', agendado_para: new Date(Date.now() + 60000), cliente_ids: ['ana', 'bia']
      });
      await getWhatsappCampanhaModel().update(
        { agendado_para: new Date(Date.now() - 1000) }, { where: { id: campanha.id } }
      );
      const primeiroWorker = workerA.executarCampanha(campanha.id);
      try {
        await Promise.race([iniciou.promise, primeiroWorker.then(() => assert.fail('Nenhum envio foi iniciado.'))]);
        await workerB.executarCampanha(campanha.id);
        assert.equal(disparos.length, 1);
      } finally {
        confirmar.resolve();
        await primeiroWorker;
      }

      const final = await workerB.getCampanha(campanha.id);
      assert.equal(final.campanha.status, 'parcial');
      assert.equal(final.campanha.enviados, 1);
      assert.equal(final.campanha.falhas, 1);
      assert.equal(new Set(disparos).size, 2);
      assert.equal(disparos.length, 2);
      assert.deepEqual(final.envios.map(envio => envio.status), ['enviado', 'falhou']);
      assert.equal(final.envios[1].erro, 'Falha simulada no provedor');
    });
  } finally {
    await db.dropSchema(schema);
    await db.close();
  }
});
