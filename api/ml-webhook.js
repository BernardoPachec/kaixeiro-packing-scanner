// POST /api/ml-webhook — recebido pelo Mercado Livre a cada notificação.
//   topic "orders_v2"  (resource /orders/{id})    -> venda nova / mudança no pedido
//   topic "shipments"  (resource /shipments/{id}) -> etiqueta liberada, impressa, despachada, cancelada
//
// Envio Flex ou Agência/Ponto de coleta vira uma linha em expedicao_pedidos (aba Pedidos) e,
// na primeira vez, uma mensagem no grupo do Telegram. Cancelamento também avisa.
// Dedup por shipment_id (chave da tabela): retry do ML ou pedido de carrinho não duplicam.
// O aviso no WhatsApp (Z-API) continua funcionando se as variáveis ZAPI_* estiverem no Vercel.

const { getOrderShipmentId, sbUpdate } = require("./_ml");
const { processarEnvio, pendente } = require("./_expedicao");
const { enviarParaGrupo, textoVenda, textoCancelado, botaoPagina, chatsPermitidos } = require("./_telegram");

const { ZAPI_INSTANCE_ID, ZAPI_TOKEN, ZAPI_CLIENT_TOKEN, WHATSAPP_NOTIFY_NUMBERS } = process.env;

async function sendWhatsApp(texto) {
  const numeros = (WHATSAPP_NOTIFY_NUMBERS || "").split(",").map((n) => n.trim()).filter(Boolean);
  if (!numeros.length || !ZAPI_INSTANCE_ID || !ZAPI_TOKEN) return; // WhatsApp desligado
  const url = `https://api.z-api.io/instances/${ZAPI_INSTANCE_ID}/token/${ZAPI_TOKEN}/send-text`;
  const headers = { "Content-Type": "application/json" };
  if (ZAPI_CLIENT_TOKEN) headers["Client-Token"] = ZAPI_CLIENT_TOKEN;
  for (const phone of numeros) {
    const r = await fetch(url, { method: "POST", headers, body: JSON.stringify({ phone, message: texto }) });
    if (!r.ok) throw new Error(`Z-API falhou (${r.status}) pra ${phone}: ${await r.text()}`);
  }
}

function readBody(req) {
  if (req.body && typeof req.body === "object") return Promise.resolve(req.body);
  return new Promise((resolve) => {
    let b = "";
    req.on("data", (c) => (b += c));
    req.on("end", () => {
      try { resolve(JSON.parse(b || "{}")); } catch { resolve({}); }
    });
  });
}

const ok = (res, obj) => {
  res.statusCode = 200;
  res.setHeader("Content-Type", "application/json");
  res.end(JSON.stringify({ ok: true, ...obj }));
};

// Avisa a venda (Telegram + WhatsApp, se ligado) e marca como avisada.
async function avisarVenda(p) {
  const erros = [];
  if (chatsPermitidos().length) {
    await enviarParaGrupo(textoVenda(p), botaoPagina(`?dia=${p.despachar_ate || ""}`, "Ver pedidos do dia")).catch((e) => erros.push(e.message));
  }
  const it = (p.itens || [])[0] || {};
  await sendWhatsApp(
    `📦 Nova venda — ${p.tipo}\n${it.titulo || "Produto"}${p.unidades > 1 ? ` — ${p.unidades} unidades ⚠️` : ""}\n` +
    `Despachar até: ${p.despachar_ate || "—"}\nDestinatário: ${p.destinatario || "—"}\nEnvio #${p.shipment_id}`
  ).catch((e) => erros.push(e.message));
  if (erros.length) throw new Error(erros.join(" | "));
  await sbUpdate("expedicao_pedidos", `shipment_id=eq.${encodeURIComponent(p.shipment_id)}`, { notificado: true });
}

module.exports = async (req, res) => {
  if (req.method !== "POST") return ok(res, {});

  const payload = await readBody(req);
  const resource = String(payload.resource || "");
  const mOrder = resource.match(/\/orders\/(\d+)/);
  const mShip = resource.match(/\/shipments\/(\d+)/);
  if (!mOrder && !mShip) return ok(res, { skipped: "tópico ignorado" });

  try {
    let shipmentId = mShip ? mShip[1] : null;
    const extra = {};
    if (mOrder) {
      // Pedido recém-pago pode ainda não ter envio: a próxima notificação tenta de novo.
      shipmentId = await getOrderShipmentId(mOrder[1]);
      if (!shipmentId) return ok(res, { skipped: "sem envio ainda" });
      extra.order_ids = [mOrder[1]];
    }

    const r = await processarEnvio(shipmentId, extra);
    if (r.acao === "erro" || r.acao === "ignorado") return ok(res, { skipped: r.acao, logistic: r.logistic });

    const p = r.pedido;
    // Venda nova, ou venda que já existia mas cujo aviso falhou antes (retry do ML).
    if (!p.notificado && pendente(p)) {
      await avisarVenda(p);
      return ok(res, { notified: true });
    }
    if (r.acao === "cancelou" && r.antes?.notificado && chatsPermitidos().length) {
      await enviarParaGrupo(textoCancelado(p)).catch((e) => console.error("aviso de cancelamento:", e.message));
    }
    return ok(res, { acao: r.acao });
  } catch (e) {
    console.error("ml-webhook erro:", e.message);
    // Erro de verdade (Telegram fora, Supabase indisponível): não-200 para o ML tentar de novo.
    res.statusCode = 502;
    res.setHeader("Content-Type", "application/json");
    return res.end(JSON.stringify({ ok: false, error: e.message }));
  }
};
