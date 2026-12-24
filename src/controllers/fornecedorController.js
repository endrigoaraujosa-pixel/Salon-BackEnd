import { getFornecedorModel } from "../models/Fornecedor.js";
import { Op } from "sequelize";

const normalizarDocumento = (value) => (value ?? '').replace(/[\s./-]/g, '').toUpperCase();

async function salvarFornecedor(Fornecedor, dados, id) {
  const db = Fornecedor.sequelize;
  return db.transaction(async transaction => {
    if (db.getDialect() === 'postgres') {
      await db.query('SELECT pg_advisory_xact_lock(hashtext(:empresa), 2)', {
        replacements: { empresa: Fornecedor.getTableName().schema },
        transaction
      });
    }

    const fornecedor = id ? await Fornecedor.findByPk(id, { transaction }) : null;
    if (id && (!fornecedor || fornecedor.deletado === 'S')) {
      return { status: 404, detail: 'Fornecedor não encontrado.' };
    }

    if (dados.cpf_cnpj !== undefined) {
      if (dados.cpf_cnpj !== null && typeof dados.cpf_cnpj !== 'string') {
        return { status: 400, detail: 'Informe o CPF/CNPJ como texto.' };
      }
      dados.cpf_cnpj = (dados.cpf_cnpj ?? '').trim();
      const documento = normalizarDocumento(dados.cpf_cnpj);

      if (documento && documento !== normalizarDocumento(fornecedor?.cpf_cnpj)) {
        const cadastrados = await Fornecedor.findAll({
          attributes: ['cpf_cnpj', 'deletado'],
          where: id ? { id: { [Op.ne]: id } } : {},
          transaction
        });
        const duplicado = cadastrados.find(item => normalizarDocumento(item.cpf_cnpj) === documento);
        if (duplicado) {
          const detail = duplicado.deletado === 'S'
            ? 'Este CPF/CNPJ já pertence a um fornecedor excluído.'
            : 'Este CPF/CNPJ já está cadastrado para outro fornecedor.';
          return { status: 409, detail };
        }
      }
    }

    const registro = fornecedor
      ? await fornecedor.update(dados, { transaction })
      : await Fornecedor.create(dados, { transaction });
    return { status: fornecedor ? 200 : 201, registro };
  });
}

const listFornecedores = async (req, res) => {
  try {
    const where = { deletado: 'N' };
    const fornecedores = await getFornecedorModel().findAll({
      where,
      order: [['nome_razosocial', 'ASC']]
    });
    res.json(fornecedores);
  } catch (error) {
    res.status(500).json({ detail: error.message });
  }
};

const listFornecedorOptions = async (req, res, includeDocument = false) => {
  try {
    const options = await getFornecedorModel().findAll({
      attributes: includeDocument === true ? ['id', 'nome_razosocial', 'cpf_cnpj'] : ['id', 'nome_razosocial'],
      where: { deletado: 'N' },
      order: [['nome_razosocial', 'ASC'], ['id', 'ASC']]
    });
    res.json(options);
  } catch (error) {
    res.status(500).json({ detail: error.message });
  }
};

const createFornecedor = async (req, res) => {
  try {
    if (!req.body.nome_razosocial || !req.body.nome_razosocial.trim()) {
      return res.status(400).json({ detail: 'Nome/Razão Social é obrigatório.' });
    }
    const { status, registro, detail } = await salvarFornecedor(getFornecedorModel(), { ...req.body });
    res.status(status).json(detail ? { detail } : registro);
  } catch (error) {
    res.status(500).json({ detail: error.message });
  }
};

const updateFornecedor = async (req, res) => {
  try {
    if (req.body.nome_razosocial && !req.body.nome_razosocial.trim()) {
      return res.status(400).json({ detail: 'Nome/Razão Social não pode ser vazio.' });
    }

    const { status, registro, detail } = await salvarFornecedor(getFornecedorModel(), { ...req.body }, req.params.id);
    res.status(status).json(detail ? { detail } : registro);
  } catch (error) {
    res.status(500).json({ detail: error.message });
  }
};

const deleteFornecedor = async (req, res) => {
  try {
    const fornecedor = await getFornecedorModel().findByPk(req.params.id);
    if (fornecedor) {
      await fornecedor.update({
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

export {
  createFornecedor, deleteFornecedor, listFornecedores, listFornecedorOptions, updateFornecedor
};

