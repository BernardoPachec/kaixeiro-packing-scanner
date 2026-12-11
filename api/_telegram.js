// api/_telegram.js — Envio de mensagens do bot do Telegram e textos das mensagens.
//
// Variáveis no Vercel:
//   TELEGRAM_BOT_TOKEN        token do @BotFather
//   TELEGRAM_CHAT_ID          id do grupo da equipe (ex.: -1001234567890). Mais de um: separe por vírgula.
//   TELEGRAM_WEBHOOK_SECRET   senha qualquer (letras/números) que protege o /api/telegram
//   APP_URL                   endereço do site (ex.: https://kaixeiro-packing-scanner.vercel.app)

const { rotuloDia, horaSP, diaSP, statusEtiqueta } = require("./_expedicao");

const { TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID, APP_URL } = process.env;

const chatsPermitidos = () => (TELEGRAM_CHAT_ID || "").split(",").map((s) => s.trim()).filter(Boolean);
const esc = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

async function tg(metodo, corpo) {
  if (!TELEGRAM_BOT_TOKEN) throw new Error("TELEGRAM_BOT_TOKEN não configurado.");
  const r = await fetch(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/${metodo}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(corpo),
  });
  const d = await r.json().catch(() => ({}));
  if (!d.ok) throw new Error(`Telegram ${metodo}: ${d.description || r.status}`);
  return d.result;
}

// Texto longo é quebrado em mensagens de até ~3800 caracteres (o limite é 4096), sempre em
// quebra de linha para não cortar tag HTML no meio.
async function enviar(chatId, texto, extra = {}) {
  const partes = [];
  let atual = "";
  for (const linha of String(texto).split("\n")) {
    if ((atual + "\n" + linha).length > 3800) { partes.push(atual); atual = linha; }
    else atual = atual ? atual + "\n" + linha : linha;
  }
  if (atual) partes.push(atual);
  for (let k = 0; k < partes.length; k++) {
    await tg("sendMessage", {
      chat_id: chatId, text: partes[k], parse_mode: "HTML", disable_web_page_preview: true,
      ...(k === partes.length - 1 ? extra : {}),
    });
  }
}

async function enviarParaGrupo(texto, extra) {
  const chats = chatsPermitidos();
  if (!chats.length) throw new Error("TELEGRAM_CHAT_ID não configurado.");
  for (const c of chats) await enviar(c, texto, extra);
}

const linkPagina = (q = "") => (APP_URL ? `${APP_URL.replace(/\/$/, "")}/expedicao.html${q}` : null);
const botaoPagina = (q, rotulo = "Abrir lista de pedidos") => {
  const url = linkPagina(q);
  return url ? { reply_markup: { inline_keyboard: [[{ text: rotulo, url }]] } } : {};
};

const ICONE = { self_service: "🏍️", drop_off: "📮", xd_drop_off: "📮" };
const tipoCurto = (p) => (p.logistic_type === "self_service" ? "FLEX" : "AGÊNCIA");
const ETIQUETA = {
  aguardando: "⏳ etiqueta ainda não liberada",
  liberada: "🟢 etiqueta liberada",
  impressa: "🖨️ etiqueta impressa",
  despachado: "✅ despachado",
  cancelado: "❌ cancelado",
};

function linhaEtiqueta(p) {
  const st = statusEtiqueta(p);
  if (st === "aguardando" && p.etiqueta_libera_em) return `⏳ etiqueta libera ${esc(horaSP(p.etiqueta_libera_em))}`;
  return ETIQUETA[st];
}

// Mensagem de cada venda nova.
function textoVenda(p) {
  const hoje = diaSP();
  const quando = rotuloDia(p.despachar_ate, hoje);
  const itens = (p.itens || []).map((i) => {
    const qtd = i.quantidade > 1 ? `<b>${i.quantidade}×</b> ` : "1× ";
    const det = [i.variacao, i.volume].filter(Boolean).map(esc).join(" · ");
    return `${qtd}${esc(i.titulo)}${det ? ` <i>(${det})</i>` : ""}\n   🏷️ ${esc(i.marca || "sem marca")}${i.sku ? ` · SKU ${esc(i.sku)}` : ""}`;
  }).join("\n");
  const alerta = p.unidades > 1 ? `\n⚠️ <b>${p.unidades} unidades neste pedido</b>` : "";
  return [
    `${ICONE[p.logistic_type] || "📦"} <b>NOVA VENDA · ${tipoCurto(p)}</b>`,
    `📅 Despachar: <b>${esc(quando.toUpperCase())}</b>${p.despachar_ate && (quando === "hoje" || quando === "amanhã") ? ` (${p.despachar_ate.slice(8, 10)}/${p.despachar_ate.slice(5, 7)})` : ""}`,
    "",
    itens + alerta,
    "",
    `👤 ${esc(p.destinatario || "—")}${p.cidade ? ` · ${esc(p.cidade)}` : ""}`,
    linhaEtiqueta(p),
    `<code>Envio ${esc(p.shipment_id)}</code>${p.order_ids?.length ? ` · <code>Pedido ${esc(p.order_ids[0])}</code>` : ""}`,
  ].join("\n");
}

function textoCancelado(p) {
  const itens = (p.itens || []).map((i) => `${i.quantidade}× ${esc(i.titulo)}`).join("\n");
  return `❌ <b>VENDA CANCELADA · ${tipoCurto(p)}</b>\nNão embalar / separar de volta:\n${itens}\n👤 ${esc(p.destinatario || "—")}\n<code>Envio ${esc(p.shipment_id)}</code>`;
}

// Lista de separação consolidada (marca -> produto -> total).
function textoSeparacao(titulo, grupos, pedidos, locais = {}) {
  if (!pedidos.length) return `${titulo}\n\nNenhum pedido pendente. 🎉`;
  const unidades = grupos.reduce((s, g) => s + g.unidades, 0);
  const flex = pedidos.filter((p) => p.logistic_type === "self_service").length;
  const linhas = [
    titulo,
    `${pedidos.length} pedidos · ${unidades} unidades · 🏍️ ${flex} Flex · 📮 ${pedidos.length - flex} Agência`,
  ];
  for (const g of grupos) {
    linhas.push("", `<b>▸ ${esc(g.marca.toUpperCase())}</b> (${g.unidades} un)`);
    for (const a of g.produtos) {
      const ok = a.separado >= a.quantidade ? "✅ " : "";
      const det = [a.variacao, a.volume].filter(Boolean).map(esc).join(" · ");
      const onde = a.sku && locais[a.sku] ? ` 📍${esc(locais[a.sku].join(", "))}` : "";
      linhas.push(`${ok}<b>${a.quantidade}×</b> ${esc(a.titulo)}${det ? ` <i>(${det})</i>` : ""}${onde}`);
    }
  }
  return linhas.join("\n");
}

// Lista pedido a pedido (para /buscar, /flex, /agencia).
function textoPedidos(titulo, pedidos, limite = 40) {
  if (!pedidos.length) return `${titulo}\n\nNada encontrado.`;
  const hoje = diaSP();
  const linhas = [titulo, `${pedidos.length} pedido(s)`];
  for (const p of pedidos.slice(0, limite)) {
    const itens = (p.itens || []).map((i) => `${i.quantidade}× ${esc(i.titulo)}`).join(" + ");
    linhas.push("", `${ICONE[p.logistic_type] || "📦"} <b>${esc(rotuloDia(p.despachar_ate, hoje))}</b> · ${esc(p.destinatario || "—")}`, `   ${itens}`, `   ${linhaEtiqueta(p)} · <code>${esc(p.shipment_id)}</code>`);
  }
  if (pedidos.length > limite) linhas.push("", `… e mais ${pedidos.length - limite}. Veja todos na página.`);
  return linhas.join("\n");
}

module.exports = {
  tg, enviar, enviarParaGrupo, chatsPermitidos, esc, linkPagina, botaoPagina,
  textoVenda, textoCancelado, textoSeparacao, textoPedidos,
};
