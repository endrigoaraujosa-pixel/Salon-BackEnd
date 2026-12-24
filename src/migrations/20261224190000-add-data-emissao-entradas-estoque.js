export default {
  async up(queryInterface, Sequelize) {
    const table = { schema: queryInterface.sequelize.options.schema, tableName: 'entradas_estoque' };
    // As entradas antigas não têm uma data de emissão comprovada.
    await queryInterface.addColumn(table, 'data_emissao', { type: Sequelize.DATEONLY, allowNull: true });
  },

  async down(queryInterface) {
    const table = { schema: queryInterface.sequelize.options.schema, tableName: 'entradas_estoque' };
    await queryInterface.removeColumn(table, 'data_emissao');
  }
};
