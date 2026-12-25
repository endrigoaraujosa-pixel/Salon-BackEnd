import { tenantInstance, evolutionConnection, publicWhatsappConfig } from '../../security/evolutionPolicy.js';
import { changeReminderCancellation } from './reminder-cancellation.service.js';
import * as whatsappService from './whatsapp.service.js';
import * as campanhaService from './campanha.service.js';
import { getLocalClientStatus, disconnectLocalClient } from './local-client.js';
import { getWhatsappConfigModel } from '../../models/WhatsappConfig.js';
// import 'dotenv/config';

export const getWhatsappConfig = async (req, res) => {
  try {
    const config = await whatsappService.getConfig();
    res.json(publicWhatsappConfig(config));
  } catch (error) {
    res.status(500).json({ detail: error.message });
  }
};

export const saveWhatsappConfig = async (req, res) => {
  try {
    const current = await whatsappService.getConfig();
    const canConfigure = req.user.role === 'admin' || req.user.perfil?.permissoes?.['configuracoes.whatsapp'] === true;
    const fields = canConfigure
      ? ['ativo', 'lembrete_24h', 'lembrete_2h', 'lembrete_1h', 'modelo_mensagem', 'api_url', 'instancia', 'token', 'agradecimento_ativo', 'agradecimento_tempo_minutos', 'agradecimento_modelo_mensagem', 'massa_intervalo_min', 'massa_intervalo_max']
      : ['massa_intervalo_min', 'massa_intervalo_max'];
    const changes = Object.fromEntries(fields.filter(key => req.body[key] !== undefined).map(key => [key, req.body[key]]));
    // An empty token means keep the saved secret; it is never returned to the browser.
    if (!changes.token) delete changes.token;
    const merged = { ...(current.toJSON ? current.toJSON() : current), ...changes };
    if (merged.api_url && merged.api_url !== 'local' && merged.instancia) {
      try { evolutionConnection(merged); } catch (error) { return res.status(400).json({ detail: error.message }); }
    }
    const config = await whatsappService.saveConfig(changes);
    res.json(publicWhatsappConfig(config));
  } catch (error) {
    res.status(500).json({ detail: error.message });
  }
};

export const getWhatsappHistory = async (req, res) => {
  try {
    const history = await whatsappService.getHistory(req.query);
    res.json(history);
  } catch (error) {
    res.status(500).json({ detail: error.message });
  }
};

export const postResendReminder = async (req, res) => {
  try {
    const { id } = req.params;
    const result = await whatsappService.resendReminder(id);
    res.json(result);
  } catch (error) {
    res.status(400).json({ detail: error.message });
  }
};

export const getLocalStatus = async (req, res) => {
  try {
    const status = getLocalClientStatus();
    res.json(status);
  } catch (error) {
    res.status(500).json({ detail: error.message });
  }
};

export const postLocalDisconnect = async (req, res) => {
  try {
    await disconnectLocalClient();
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ detail: error.message });
  }
};

export const startLocalIntegration = async (req, res) => {
  try {
    const instance = tenantInstance();
    const urlEvolution = process.env.EVOLUTION_API_URL + "/instance/create";
    const payload = {
      instanceName: instance,
      qrcode: true,
      integration: "WHATSAPP-BAILEYS"
    }

    const response = await fetch(urlEvolution, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(15000),
      headers: {
        'Content-Type': 'application/json',
        'apiKey': process.env.EVOLUTION_API_TOKEN
      },
      body: JSON.stringify(payload)
    });

    if (response.ok) {
      const result = await response.json();

      await whatsappService.saveConfig({
        api_url: 'external',
        instancia: result.instance.instanceName,
        token: result.hash,
      });

      res.json({
        success: true,
        message: 'Integração iniciada com sucesso',
        data: { instance: { instanceName: instance }, qrcode: result.qrcode }
      });

    } else {
      const errorData = await response.json();
      res.status(500).json({ detail: errorData.detalhe });
    }
  } catch (error) {
    res.status(500).json({ detail: error.message });
  }
};

export const getExternalStatus = async (req, res) => {
  try {
    const instance = tenantInstance();
    if (req.params.instance !== instance && req.params.instance !== req.headers['x-tenant-id']) {
      return res.status(403).json({ detail: 'Instância não pertence a esta empresa.' });
    }
    const urlEvolution = process.env.EVOLUTION_API_URL + `/instance/connectionState/${instance}`;

    const response = await fetch(urlEvolution, {
      method: 'GET',
      redirect: 'error',
      signal: AbortSignal.timeout(15000),
      headers: {
        'apiKey': process.env.EVOLUTION_API_TOKEN
      }
    });

    const result = await response.json();
    if (response.ok) {
      res.json({ ...result, message: "status consultado com sucesso", success: true });
    } else {
      res.status(200).json({ message: result.error || "Erro ao consultar status", success: false });
    }
  } catch (error) {
    res.status(500).json({ detail: error.message });
  }
};

export const getExternalQrCode = async (req, res) => {
  try {
    const instance = tenantInstance();
    if (req.params.instance !== instance && req.params.instance !== req.headers['x-tenant-id']) {
      return res.status(403).json({ detail: 'Instância não pertence a esta empresa.' });
    }
    const urlEvolution = process.env.EVOLUTION_API_URL + `/instance/connect/${instance}`;

    const response = await fetch(urlEvolution, {
      method: 'GET',
      redirect: 'error',
      signal: AbortSignal.timeout(15000),
      headers: {
        'apiKey': process.env.EVOLUTION_API_TOKEN
      }
    });

    if (response.ok) {
      const result = await response.json();
      res.json(result);
    } else {
      const errorData = await response.json();
      res.status(500).json({ detail: errorData.detail || "Erro ao buscar qr code" });
    }
  } catch (error) {
    res.status(500).json({ detail: error.message });
  }
};

export const postCheckWhatsappNumber = async (req, res) => {
  try {
    const { phone } = req.body;
    if (!phone) {
      return res.status(400).json({ detail: "Telefone não fornecido." });
    }
    const result = await whatsappService.checkWhatsappNumber(phone);
    res.json(result);
  } catch (error) {
    res.status(500).json({ detail: error.message });
  }
};

// ─── Campanhas de Mensagem em Massa ───────────────────────────────────────────

export const listCampanhas = async (req, res) => {
  try {
    const result = await campanhaService.listCampanhas(req.query);
    res.json(result);
  } catch (error) {
    res.status(500).json({ detail: error.message });
  }
};

export const listDestinatarios = async (req, res) => {
  try {
    res.json(await campanhaService.listarDestinatarios());
  } catch (error) {
    res.status(400).json({ detail: error.message });
  }
};

export const listDestinatariosPeriodo = async (req, res) => {
  try {
    res.json(await campanhaService.listDestinatariosPeriodo(req.query));
  } catch (error) {
    res.status(400).json({ detail: error.message });
  }
};

export const getCampanha = async (req, res) => {
  try {
    const { id } = req.params;
    const result = await campanhaService.getCampanha(id, req.query?.edicao === '1');
    res.json(result);
  } catch (error) {
    res.status(404).json({ detail: error.message });
  }
};

export const createCampanha = async (req, res) => {
  try {
    const usuarioNome = req.user?.name || req.user?.email || 'Sistema';
    const campanha = await campanhaService.createCampanha(req.body, usuarioNome);
    res.status(201).json(campanha);
  } catch (error) {
    res.status(400).json({ detail: error.message });
  }
};

export const cancelarCampanha = async (req, res) => {
  try {
    const { id } = req.params;
    const campanha = await campanhaService.cancelarCampanha(id);
    res.json(campanha);
  } catch (error) {
    res.status(400).json({ detail: error.message });
  }
};

function acaoCampanha(acao) {
  return async (req, res) => {
    try {
      res.json(await acao(req.params.id, req.body));
    } catch (error) {
      res.status(400).json({ detail: error.message });
    }
  };
}

export const pausarCampanha = acaoCampanha(campanhaService.pausarCampanha);
export const retomarCampanha = acaoCampanha(campanhaService.retomarCampanha);
export const editarCampanha = acaoCampanha(campanhaService.editarCampanha);

export const postCancelReminder = async (req, res) => {
  try {
    res.json(await changeReminderCancellation(req.params.id, true));
  } catch (error) {
    res.status(400).json({ detail: error.message });
  }
};

export const postUndoCancelReminder = async (req, res) => {
  try {
    res.json(await changeReminderCancellation(req.params.id, false));
  } catch (error) {
    res.status(400).json({ detail: error.message });
  }
};
