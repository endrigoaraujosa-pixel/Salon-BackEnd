export default {
  async up(queryInterface, Sequelize) {
    await queryInterface.addColumn({
      schema: queryInterface.sequelize.options.schema,
      tableName: 'produtos'
    }, 'fornecedor_id', { type: Sequelize.STRING(36), allowNull: true });
  },

  async down(queryInterface) {
    await queryInterface.removeColumn({
      schema: queryInterface.sequelize.options.schema,
      tableName: 'produtos'
    }, 'fornecedor_id');
  }
};
