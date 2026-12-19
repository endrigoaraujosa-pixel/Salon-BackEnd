export const avisoEmailCliente = "Informe um e-mail válido, como nome@exemplo.com.br, ou deixe o campo em branco.";

export function emailClienteValido(valor) {
  if (valor == null) return true;
  if (typeof valor !== "string") return false;
  const email = valor.trim();
  if (!email) return true;
  const [usuario, dominio, ...extras] = email.split("@");
  if (!usuario || !dominio || extras.length || email.length > 254 || usuario.length > 64) return false;
  if (!/^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+$/i.test(usuario) ||
      usuario.startsWith(".") || usuario.endsWith(".") || usuario.includes("..")) return false;

  const partes = dominio.split(".");
  return partes.length >= 2 && /^[a-z]{2,63}$/i.test(partes.at(-1)) &&
    partes.every(parte => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(parte));
}
