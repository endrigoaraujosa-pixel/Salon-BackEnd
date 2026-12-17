// Expande os grupos antigos sem sobrescrever decisões individuais.
const groups = {
  "relatorios.vendas": [
    "relatorios.produtos",
    "relatorios.servicos",
    "relatorios.faturamento_diario",
    "relatorios.faturamento_mensal",
    "relatorios.comparativo_desempenho"
  ],
  "relatorios.operacional": [
    "relatorios.resultado_consolidado",
    "relatorios.rentabilidade_servicos",
    "relatorios.rentabilidade_produtos",
    "relatorios.analitico_vendas"
  ],
  "relatorios.estoque": [
    "relatorios.estoque_atual",
    "relatorios.estoque_movimentacao",
    "relatorios.estoque_abaixo_minimo",
    "relatorios.estoque_sem_estoque",
    "relatorios.estoque_valorizacao",
    "relatorios.estoque_consumo_insumos",
    "relatorios.estoque_mais_movimentados",
    "relatorios.estoque_sem_movimentacao",
    "relatorios.estoque_historico_ajustes",
    "relatorios.estoque_inventario",
    "relatorios.estoque_entradas",
    "relatorios.estoque_perdas_quebras",
    "relatorios.estoque_variacao_preco"
  ]
};

export function expandReportPermissions(permissions) {
  const result = { ...permissions };
  for (const [group, keys] of Object.entries(groups)) {
    if (!Object.hasOwn(result, group)) continue;
    for (const key of keys) {
      if (!Object.hasOwn(result, key)) result[key] = result[group] === true;
    }
    delete result[group];
  }
  return result;
}
