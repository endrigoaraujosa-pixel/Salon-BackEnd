// Executar em PostgreSQL descartável com DB_DATABASE=entrada_qa.
import Sequelize from 'sequelize';
import migration from '../src/migrations/20261224190000-add-data-emissao-entradas-estoque.js';
import { formatAgendaDate } from '../src/utils/agendaDateTime.js';
import assert from 'node:assert/strict';
import { sequelize } from '../src/config/db.js';
import { tenantStorage } from '../src/config/tenantContext.js';
import { getEntradaDetail, produtosEntrada, registrarEntrada, verificarNota, ultimoCustoEntrada } from '../src/controllers/estoqueController.js';
import { filtrosEntradas, relatorioMovimentacaoEstoque, relatorioEstoqueEntradas, relatorioVariacaoPreco } from '../src/controllers/reportController.js';

assert.equal(sequelize.getDatabaseName(), 'entrada_qa');
sequelize.options.logging = false;
const schema = 'qa_' + Date.now();
async function executar(fn, body, query = {}, params = {}) {
  const res = {
    code: 200,
    status(code) { this.code = code; return this; },
    json(data) { this.data = data; }
  };
  await fn({ body, query, params, user: { id: 'qa', name: 'Teste' } }, res);
  assert.ok(res.code < 500, JSON.stringify(res.data));
  return res;
}

await sequelize.createSchema(schema);
try {
  await tenantStorage.run(schema, async () => {
    const models = {};
    for (const name of ['Produto', 'Fornecedor', 'EntradaEstoque', 'EntradaEstoqueItem', 'MovimentacaoEstoque', 'Despesa', 'Categoria', 'VendaDireta']) {
      const mod = await import('../src/models/' + name + '.js');
      models[name] = mod['get' + name + 'Model']();
      await models[name].sync();
    }
    const { Produto, Fornecedor, Despesa, EntradaEstoque, MovimentacaoEstoque } = models;
    const produto = await Produto.create({ nome: 'Teste', quantidade_por_unidade: 2 });
    const opcoes = (await executar(produtosEntrada, {})).data;
    assert.equal(opcoes[0].id, produto.id);
    assert.equal(opcoes[0].custo_unitario, undefined);
    const fornecedor = await Fornecedor.create({ nome_razosocial: 'Fornecedor QA' });
    const item = (quantidade, valor_custo) => ({ produto_id: produto.id, quantidade, valor_custo });
    const nota = { fornecedor_id: fornecedor.id, numero_nota: '123', serie_nota: '1', data_emissao: '2020-02-29', data_entrada: '1999-01-01',
      itens: [item(10, 10), item(5, 12)], qtd_parcelas: 3 };
    assert.equal((await executar(verificarNota, nota)).data.duplicada, false);
    const resultados = await Promise.all([executar(registrarEntrada, nota), executar(registrarEntrada, nota)]);
    assert.deepEqual(resultados.map(r => r.code).sort(), [201, 400]);
    const { entrada } = resultados.find(r => r.code === 201).data;
    assert.equal(entrada.valor_total, 160);
    assert.equal(entrada.data_emissao, '2020-02-29');
    assert.equal(entrada.data_entrada, formatAgendaDate(entrada.criado_em));
    assert.notEqual(entrada.data_entrada, '1999-01-01');
    assert.ok(entrada.despesas.every(d => d.data_documento === entrada.data_emissao));
    assert.equal(entrada.despesas[0].data_vencimento, entrada.data_entrada);
    assert.deepEqual(entrada.despesas.map(d => d.valor), [53.34, 53.33, 53.33]);
    assert.equal((await produto.reload()).quantidade_estoque, 30);
    assert.equal(produto.custo_unitario, 12);
    assert.equal(await MovimentacaoEstoque.count(), 2);
    assert.equal((await executar(ultimoCustoEntrada, {}, {}, { id: produto.id })).data.custo, 12);
    assert.equal((await executar(verificarNota, nota)).data.duplicada, true);
    const rel = await executar(relatorioEstoqueEntradas, {}, { produto_id: produto.id, fornecedor_id: fornecedor.id });
    assert.deepEqual(rel.data.totais, { total_entradas: 1, total_itens: 2, total_quantidade: 15, total_valor: 160 });
    const detalhe = (await executar(getEntradaDetail, {}, {}, {id:entrada.id})).data;
    assert.equal(detalhe.itens.length, 2);
    assert.equal(detalhe.despesas.length, 3);
    assert.equal(detalhe.condicao_pagamento, 'aprazo');
    const movimentos = (await executar(relatorioMovimentacaoEstoque, {}, {produto_id:produto.id})).data;
    assert.equal(movimentos.totais.total_entradas, 30);
    assert.equal(movimentos.movimentacoes.reduce((v,m) => v + m.valor_total, 0), 160);
    const variacao = await executar(relatorioVariacaoPreco, {}, { produto_id: produto.id });
    assert.equal(variacao.data.registros.find(r => r.custo_unitario === 12).variacao_percentual, 20);
    const outra = { ...nota, serie_nota: '2', natureza_operacao: 'compra_vista' };
    for (const invalido of [item(0, 10), item(1, -1), item(1, ''), item('abc', 10)]) {
      assert.equal((await executar(registrarEntrada, { ...outra, itens: [item(1, 2), invalido] })).code, 400);
    }
    assert.equal(await EntradaEstoque.count(), 1);
    assert.equal((await produto.reload()).quantidade_estoque, 30);
    assert.equal(await MovimentacaoEstoque.count(), 2);
    const vista = await executar(registrarEntrada, { ...outra, itens: [item(1.25, 4)] });
    assert.equal(vista.data.entrada.despesas[0].pago, true);
    assert.equal(vista.data.entrada.valor_total, 5);
    for (const natureza_operacao of ['bonificacao','troca','garantia','transferencia','compra_prazo']) {
      const gratis = await executar(registrarEntrada, { ...nota, numero_nota: natureza_operacao,
        natureza_operacao, gerar_financeiro: natureza_operacao !== 'compra_prazo', itens: [item(1, 2)] });
      assert.equal(gratis.data.entrada.despesas.length, 0);
      assert.equal(gratis.data.entrada.gerar_financeiro, false);
    }
    assert.equal(await Despesa.count(), 4);
    assert.equal((await produto.reload()).quantidade_estoque, 42.5);
    assert.equal((await executar(relatorioEstoqueEntradas, {})).data.totais.total_valor, 175);
    const consultar = async query => (await executar(relatorioEstoqueEntradas, {}, query)).data;
    const filtrado = await consultar({ numero_nota: ' 123 ', fornecedor_id: fornecedor.id,
      data_inicio: entrada.data_entrada, data_fim: vista.data.entrada.data_entrada });
    assert.deepEqual(filtrado.totais, { total_entradas: 2, total_itens: 3, total_quantidade: 16.25, total_valor: 165 });
    assert.ok(filtrado.entradas.every(n => n.gerou_conta_pagar === true));
    assert.ok((await consultar({})).entradas.filter(n => n.numero_nota !== '123').every(n => n.gerou_conta_pagar === false));
    assert.deepEqual(filtrado.entradas.map(n => n.serie_nota).sort(), ['1','2']);
    for (const query of [{numero_nota:'12'}, {numero_nota:'00123'}, {numero_nota:'%'},
      {numero_nota:'123', fornecedor_id:'outro'}, {numero_nota:'123', produto_id:'outro'},
      {numero_nota:'123', categorias:'outra'}, {numero_nota:'123', data_inicio:'2001-01-01', data_fim:'2001-01-02'}]) {
      assert.equal((await consultar(query)).totais.total_entradas, 0);
    }
    assert.equal((await consultar({numero_nota:' '})).totais.total_valor, 175);
    const categoria = await models.Categoria.create({nome:'Tratamento'});
    const outro = await Produto.create({nome:'Produto de teste com nome longo '.repeat(5), categoria_id:categoria.id});
    await executar(registrarEntrada, {...nota, numero_nota:'00123', gerar_financeiro:false,
      itens:[item(2, 3.55), {produto_id:outro.id, quantidade:1.125, valor_custo:4.8}]});
    const notaComZeros = await consultar({numero_nota:'00123'});
    assert.equal(notaComZeros.totais.total_valor, 12.5);
    assert.equal((await consultar({numero_nota:'123'})).totais.total_valor, 165);
    const parcial = await consultar({numero_nota:'00123', categorias:categoria.id, produto_id:outro.id});
    assert.deepEqual(parcial.totais, {total_entradas:1,total_itens:1,total_quantidade:1.125,total_valor:5.4});
    assert.equal(parcial.entradas[0].itens[0].produto_nome, outro.nome);
    assert.equal(parcial.entradas[0].itens[0].valor_custo, 4.8);
    assert.equal(parcial.entradas[0].itens[0].subtotal, 5.4);
    assert.equal(await Despesa.count(), 4);
    const filtros = (await executar(filtrosEntradas, {})).data;
    assert.equal(filtros.produtos.length, 2);
    assert.deepEqual(Object.keys(filtros.produtos[0]).sort(), ['id', 'nome']);
    assert.equal(filtros.categorias[0].id, categoria.id);
    const bissexto = (await executar(registrarEntrada, {
      ...nota, numero_nota:'BISSEXTO', itens:[item(1,0.12)], qtd_parcelas:12, vencimento_primeira_parcela:'2028-01-31'
    })).data.entrada;
    assert.equal(bissexto.despesas[1].data_vencimento, '2028-02-29');
    assert.equal(bissexto.despesas.length, 12);
    assert.ok(bissexto.despesas.every(d => d.valor === 0.01));
    const fracao = (await executar(registrarEntrada, {
      ...nota, numero_nota:'MEIO', itens:[item(1.005,1)], vencimento_primeira_parcela:'2027-01-31'
    })).data.entrada;
    assert.equal(fracao.valor_total, 1.01);
    assert.deepEqual(fracao.despesas.map(d=>d.data_vencimento), ['2027-01-31','2027-02-28','2027-03-31']);
    assert.deepEqual(fracao.despesas.map(d=>d.valor), [0.35,0.33,0.33]);
    const retro = await executar(registrarEntrada, {...nota,numero_nota:'RETRO',data_emissao:'2020-01-01',gerar_financeiro:false});
    const registro = formatAgendaDate(retro.data.entrada.criado_em);
    const relRetro = await consultar({numero_nota:'RETRO',data_inicio:registro,data_fim:registro});
    assert.equal(relRetro.totais.total_valor,160);
    assert.equal(relRetro.entradas[0].data_emissao,'2020-01-01');
    assert.equal(relRetro.entradas[0].data_entrada,registro);
    assert.equal((await consultar({numero_nota:'RETRO',data_inicio:'2020-01-01',data_fim:'2020-01-01'})).totais.total_entradas,0);
    const outroFornecedor = await Fornecedor.create({nome_razosocial:fornecedor.nome_razosocial,cpf_cnpj:'01234567890'});
    const saldoAntes = (await produto.reload()).quantidade_estoque;
    const linhas = [item(1,2), {...item(1,4), produto_id:outro.id}];
    const simultaneas = await Promise.all([fornecedor, outroFornecedor].map((f,i) => executar(registrarEntrada, {
      ...nota, fornecedor_id:f.id, numero_nota:'CONCORRENTE', itens:i ? [...linhas].reverse() : linhas, gerar_financeiro:false
    })));
    assert.deepEqual(simultaneas.map(r=>r.code), [201,201]);
    assert.equal((await produto.reload()).quantidade_estoque, Number((saldoAntes+4).toFixed(3)));
    const porFornecedor = await consultar({numero_nota:'CONCORRENTE', fornecedor_id:outroFornecedor.id});
    assert.equal(porFornecedor.entradas[0].fornecedor_cpf_cnpj,'01234567890');
    assert.equal(porFornecedor.totais.total_valor,6);
    const dia = deslocamento => formatAgendaDate(new Date(Date.now() + deslocamento * 86400000));
    for (const dias of [-1, 0]) {
      const valida = await executar(registrarEntrada, {
        ...nota, numero_nota: 'DATA' + dias, data_emissao: dia(dias), gerar_financeiro: false
      });
      assert.equal(valida.code, 201);
    }
    const zero = await executar(registrarEntrada, { ...nota, numero_nota: 'ZERO', itens: [item(1, 0)] });
    assert.equal(zero.code, 201);
    assert.equal((await consultar({ numero_nota: 'ZERO' })).entradas[0].gerou_conta_pagar, false);
    const saldoFinal = (await produto.reload()).quantidade_estoque;
    const despesasAntes = await Despesa.count();
    const movimentosAntes = await MovimentacaoEstoque.count();
    const futura = await executar(registrarEntrada, {
      ...nota, numero_nota: 'INVALIDA', data_emissao: dia(1), data_entrada: dia(2)
    });
    assert.equal(futura.code, 400);
    assert.match(futura.data.detail, /posterior à data atual/);
    assert.equal(await MovimentacaoEstoque.count(), movimentosAntes);
    for (const invalido of [{itens:[item(1,0.01)], qtd_parcelas:2}, {gerar_financeiro:'false'}, {data_emissao:'2026-02-30'}, {data_emissao:undefined}, {data_emissao:''}, {itens:[null]}, {serie_nota:1},
      {itens:[item(1.0001,1)]}, {itens:[item(1,0.001)]}, {qtd_parcelas:-1}]) {
      assert.equal((await executar(registrarEntrada,{...nota,numero_nota:'INVALIDA',...invalido})).code,400);
    }
    assert.equal((await consultar({numero_nota:'INVALIDA'})).totais.total_entradas,0);
    assert.equal((await produto.reload()).quantidade_estoque, saldoFinal);
    assert.equal(await Despesa.count(), despesasAntes);
    // Simular o esquema anterior apenas neste banco descartável.
    const qi = sequelize.getQueryInterface();
    const original = sequelize.options.schema;
    try {
      sequelize.options.schema = schema;
      await migration.down(qi);
      await migration.up(qi, Sequelize);
      const antiga = await EntradaEstoque.findByPk(entrada.id);
      assert.equal(antiga.data_entrada, entrada.data_entrada);
      assert.equal(antiga.data_emissao, null);
      assert.equal(antiga.valor_total, 160);
    } finally {
      sequelize.options.schema = original;
    }
    console.log('OK: emissão, entrada automática e migração');
    console.log('OK: concorrência, documentos, filtros, datas, centavos, detalhes e movimentos');
    console.log('OK: filtros, nomes, série, custos, quantidades e totais');
    console.log('OK: estoque, duplicidade concorrente, rollback, financeiro e relatórios');
  });
} finally {
  await sequelize.dropSchema(schema);
  await sequelize.close();
}
