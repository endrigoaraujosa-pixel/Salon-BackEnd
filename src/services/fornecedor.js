import { getFornecedorModel } from "../models/Fornecedor.js";

export async function validarFornecedorObrigatorio(nome, nomeAnterior) {
  if (typeof nome !== "string" || !nome.trim()) {
    return "Selecione um fornecedor.";
  }
  if (nome === nomeAnterior) return null;

  const fornecedor = await getFornecedorModel().findOne({
    attributes: ["id"],
    where: { nome_razosocial: nome, deletado: "N" }
  });
  return fornecedor ? null : "Selecione um fornecedor cadastrado e ativo.";
}
