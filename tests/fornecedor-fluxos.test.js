import assert from 'node:assert/strict';
import { test, mock, after } from 'node:test';
import { Sequelize } from 'sequelize';
import { tenantStorage } from '../src/config/tenantContext.js';

const db = new Sequelize('sqlite::memory:', { logging: false });
mock.module('../src/config/db.js', { namedExports: { sequelize: db } });
const { createFornecedor, listFornecedorOptions, updateFornecedor, deleteFornecedor } = await import('../src/controllers/fornecedorController.js');
const { createProd, updateProd } = await import('../src/controllers/produtoController.js');
const { createDespesa, updateDespesa } = await import('../src/controllers/despesaController.js');
const { registrarEntrada, verificarNota } = await import('../src/controllers/estoqueController.js');

const { relatorioEstoqueEntradas } = await import('../src/controllers/reportController.js');
const models = {};
for (const name of ['Fornecedor', 'Produto', 'Despesa', 'EntradaEstoque', 'EntradaEstoqueItem', 'MovimentacaoEstoque', 'Categoria']) {
  models[name] = (await import(`../src/models/${name}.js`))[`get${name}Model`];
}

after(() => db.close());

async function call(handler, body = {}, id) {
  const res = {
    statusCode: 200,
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.payload = payload; return this; }
  };
  await handler({ body, query: {}, params: { id, pid: id } }, res);
  return res;
}

test('fornecedores ativos, registros históricos e entrada com atualização de estoque e financeiro', async () => {
  await tenantStorage.run('fornecedor_test', async () => {
    for (const getModel of Object.values(models)) await getModel().sync();
    const active = await models.Fornecedor().create({ nome_razosocial: 'Fornecedor ativo', email: 'privado@example.test' });
    const deleted = await models.Fornecedor().create({ nome_razosocial: 'Fornecedor removido', deletado: 'S' });
    const options = await call(listFornecedorOptions);
    assert.equal(options.statusCode, 200);
    assert.deepEqual(options.payload.map(row => row.toJSON()), [
      { id: active.id, nome_razosocial: active.nome_razosocial }
    ]);

    const productFields = { nome: 'Produto teste', categoria_id: 'categoria' };
    const expenseFields = { descricao: 'Despesa teste', valor: 20 };
    for (const [create, fields] of [[createProd, productFields], [createDespesa, expenseFields]]) {
      assert.equal((await call(create, fields)).statusCode, 400);
      assert.equal((await call(create, { ...fields, fornecedor: deleted.nome_razosocial })).statusCode, 400);
    }
    const product = await call(createProd, { ...productFields, fornecedor: active.nome_razosocial });
    assert.equal(product.statusCode, 201, JSON.stringify(product.payload));
    const productId = product.payload.id;
    const expense = await call(createDespesa, { ...expenseFields, fornecedor: active.nome_razosocial });
    assert.equal(expense.statusCode, 201, JSON.stringify(expense.payload));

    await models.Produto().update({ fornecedor: 'Nome histórico' }, { where: { id: productId } });
    assert.equal((await call(updateProd, { fornecedor: 'Nome histórico' }, productId)).statusCode, 200);
    assert.equal((await call(updateProd, { fornecedor: '' }, productId)).statusCode, 400);
    const legacyExpense = await models.Despesa().create({ ...expenseFields, fornecedor: '' });
    assert.equal((await call(updateDespesa, { fornecedor: '' }, legacyExpense.id)).statusCode, 400);
    assert.equal((await call(updateDespesa, { pago: true, status: 'Pago' }, legacyExpense.id)).statusCode, 200);
    assert.equal((await call(updateDespesa, { pago: false, status: 'Aberto' }, legacyExpense.id)).statusCode, 200);

    const invoice = { data_entrada: '2026-12-24', numero_nota: '101', serie_nota: '1' };
    await models.EntradaEstoque().create({ ...invoice, fornecedor_nome: ' FORNECEDOR ATIVO ' });
    const purchase = {
      ...invoice,
      data_emissao: '2020-02-29',
      fornecedor_id: active.id,
      fornecedor_nome: 'Nome no payload',
      natureza_operacao: 'compra_vista',
      itens: [{ produto_id: productId, quantidade: 1.125, valor_custo: 8 }]
    };
    assert.equal((await call(registrarEntrada, { ...purchase, fornecedor_id: undefined })).statusCode, 400);
    assert.equal((await call(registrarEntrada, { ...purchase, fornecedor_id: deleted.id })).statusCode, 400);
    const duplicate = await call(registrarEntrada, purchase);
    assert.equal(duplicate.statusCode, 400, JSON.stringify(duplicate.payload));
    assert.match(duplicate.payload.detail, /Duplicidade/);
    const failedPurchase = await call(registrarEntrada, {
      ...purchase,
      numero_nota: '102',
      itens: [...purchase.itens, { produto_id: 'inexistente', quantidade: 1, valor_custo: 8 }]
    });
    assert.equal(failedPurchase.statusCode, 404);
    assert.equal(await models.EntradaEstoque().count(), 1);
    assert.equal(await models.MovimentacaoEstoque().count(), 0);

    const result = await call(registrarEntrada, { ...purchase, numero_nota: '102' });
    assert.equal(result.statusCode, 201, JSON.stringify(result.payload));
    assert.equal(result.payload.entrada.fornecedor_nome, active.nome_razosocial);
    assert.equal(result.payload.entrada.despesas[0].fornecedor, active.nome_razosocial);
    assert.equal(result.payload.entrada.despesas[0].valor, 9);
    assert.equal(result.payload.entrada.data_emissao, '2020-02-29');
    assert.equal(result.payload.entrada.despesas[0].data_documento, '2020-02-29');
    assert.equal(result.payload.entrada.despesas[0].data_pagamento, result.payload.entrada.data_entrada);
    assert.equal((await models.Produto().findByPk(productId)).quantidade_estoque, 1.125);
    assert.equal(await models.MovimentacaoEstoque().count(), 1);
  });
});

test('CPF/CNPJ ignora espaços, máscara e caixa ao verificar duplicidade', async () => {
  await tenantStorage.run('documento_fornecedor_test', async () => {
    await models.Fornecedor().sync();
    const original = await models.Fornecedor().create({
      nome_razosocial: 'Fornecedor histórico',
      cpf_cnpj: '  11.234.567/0001-01 '
    });
    const duplicate = await call(createFornecedor, {
      nome_razosocial: 'Novo fornecedor',
      cpf_cnpj: '11234567000101'
    });
    assert.equal(duplicate.statusCode, 409);
    assert.match(duplicate.payload.detail, /já está cadastrado/);

    const edited = await call(updateFornecedor, { cpf_cnpj: ' 11234567000101  ' }, original.id);
    assert.equal(edited.statusCode, 200);
    assert.equal(edited.payload.cpf_cnpj, '11234567000101');
    const other = await call(createFornecedor, { nome_razosocial: 'Outro', cpf_cnpj: '  12.ABC.345/01DE-35 ' });
    assert.equal(other.statusCode, 201);
    assert.equal(other.payload.cpf_cnpj, '12.ABC.345/01DE-35');
    assert.equal((await call(updateFornecedor, { cpf_cnpj: '12abc34501de35' }, original.id)).statusCode, 409);

    assert.equal((await call(deleteFornecedor, {}, original.id)).statusCode, 200);
    const archived = await call(createFornecedor, { nome_razosocial: 'Novo', cpf_cnpj: '11234567000101' });
    assert.equal(archived.statusCode, 409);
    assert.match(archived.payload.detail, /fornecedor excluído/);

    for (const nome_razosocial of ['Sem documento A', 'Sem documento B']) {
      const empty = await call(createFornecedor, { nome_razosocial, cpf_cnpj: '  ' });
      assert.equal(empty.statusCode, 201);
      assert.equal(empty.payload.cpf_cnpj, '');
    }
  });
});

test('produto mantém o fornecedor selecionado quando dois cadastros têm o mesmo nome', async () => {
  await tenantStorage.run('fornecedor_produto_documento_test', async () => {
    await models.Fornecedor().sync();
    await models.Produto().sync();
    const first = await models.Fornecedor().create({ nome_razosocial: 'Fornecedor', cpf_cnpj: '11.111.111/0001-11' });
    const second = await models.Fornecedor().create({ nome_razosocial: 'Fornecedor', cpf_cnpj: '22.222.222/0001-22' });
    const options = {
      status(code) { this.statusCode = code; return this; },
      json(payload) { this.payload = payload; }
    };
    await listFornecedorOptions({}, options, true);
    assert.equal(options.payload.find(row => row.id === second.id).cpf_cnpj, second.cpf_cnpj);

    const created = await call(createProd, {
      nome: 'Produto com fornecedor vinculado',
      categoria_id: 'categoria',
      fornecedor_id: second.id
    });
    assert.equal(created.statusCode, 201, JSON.stringify(created.payload));
    const stored = await models.Produto().findByPk(created.payload.id);
    assert.equal(stored.fornecedor_id, second.id);
    assert.equal(stored.fornecedor, second.nome_razosocial);

    assert.equal((await call(updateProd, { fornecedor_id: first.id }, stored.id)).statusCode, 200);
    assert.equal((await stored.reload()).fornecedor_id, first.id);
    assert.equal((await call(updateProd, { fornecedor_id: 'inexistente' }, stored.id)).statusCode, 400);
  });
});

test('nota fiscal só se repete com mesmo fornecedor, número e série', async () => {
  await tenantStorage.run('nota_fiscal_test', async () => {
    for (const getModel of Object.values(models)) await getModel().sync();
    const a = await models.Fornecedor().create({ nome_razosocial: 'Distribuidora', cpf_cnpj: '111' });
    const b = await models.Fornecedor().create({ nome_razosocial: 'Distribuidora', cpf_cnpj: '222' });
    const produto = await models.Produto().create({ nome: 'Produto' });
    const nota = {
      fornecedor_id: a.id, numero_nota: '123', serie_nota: '1', data_emissao: '2020-02-29',
      natureza_operacao: 'compra_vista',
      itens: [{ produto_id: produto.id, quantidade: 1, valor_custo: 10 }]
    };
    for (const dados of [nota, { ...nota, fornecedor_id: b.id }, { ...nota, serie_nota: '2' }, { ...nota, numero_nota: '124' }]) {
      assert.equal((await call(verificarNota, dados)).payload.duplicada, false);
      assert.equal((await call(registrarEntrada, dados)).statusCode, 201);
      assert.equal((await call(verificarNota, dados)).payload.duplicada, true);
      const repetida = await call(registrarEntrada, { ...dados, data_emissao: '2020-03-01', numero_nota: ' ' + dados.numero_nota });
      assert.equal(repetida.statusCode, 400);
      assert.equal(repetida.payload.code, 'NOTA_DUPLICADA');
      assert.match(repetida.payload.detail, /já foi cadastrada para este fornecedor/);
    }
    assert.equal(await models.EntradaEstoque().count(), 4);
    assert.equal(await models.MovimentacaoEstoque().count(), 4);
    assert.equal(await models.Despesa().count(), 4);
    assert.equal((await produto.reload()).quantidade_estoque, 4);
  });
});

test('entradas exibem o documento do fornecedor vinculado sem inferir pelo nome', async () => {
  await tenantStorage.run('documento_entrada_test', async () => {
    for (const getModel of Object.values(models)) await getModel().sync();
    const nome = 'Mesmo nome';
    for (const [numero, documento] of [['1', '01234567890'], ['2', '12.345.678/0001-90'], ['3', ''], ['4', null]]) {
      const fornecedor = documento === null ? null : await models.Fornecedor().create({
        nome_razosocial: nome, cpf_cnpj: documento
      });
      await models.EntradaEstoque().create({
        fornecedor_id: fornecedor?.id, fornecedor_nome: nome, numero_nota: numero, serie_nota: '1', data_entrada: '2026-12-24'
      });
    }
    const rel = await call(relatorioEstoqueEntradas);
    assert.equal(rel.statusCode, 200);
    assert.ok(rel.payload.entradas.every(n => n.data_emissao == null && n.data_entrada === '2026-12-24'));
    assert.deepEqual(Object.fromEntries(rel.payload.entradas.map(n => [n.numero_nota, n.fornecedor_cpf_cnpj])), {
      1: '01234567890', 2: '12.345.678/0001-90', 3: null, 4: null
    });
  });
});
