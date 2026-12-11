// api/telegram.js — Comandos do bot do Telegram (qualquer pessoa do grupo pode digitar).
//
// POST /api/telegram                 -> o Telegram manda cada mensagem do grupo aqui
// GET  /api/telegram?configurar=SENHA -> liga o webhook e o menu de comandos (rodar 1x após o deploy)
//
// Comandos (lista em COMANDOS; para criar um novo, adicione ali e no switch de responder()).

const { listarAbertos, proximoDia, agregar, filtrar, pendente, locaisPorSku, sincronizar, diaSP, rotuloDia } = require("./_expedicao");
const { tg, enviar, chatsPermitidos, esc, textoSeparacao, textoPedidos, botaoPagina, linkPagina, textoCancelado, enviarParaGrupo } = require("./_telegram");

const { TELEGRAM_WEBHOOK_SECRET } = process.env;

const COMANDOS = [
  ["hoje", "Lista de separação do que despacha hoje"],
  ["amanha", "Lista do próximo despacho (para adiantar a embalagem)"],
  ["pendentes", "Tudo que ainda não foi despachado"],
  ["flex", "Pedidos Flex pendentes"],
  ["agencia", "Pedidos Agência pendentes"],
  ["marca", "Pedidos de uma marca. Ex.: /marca cadillac"],
  ["buscar", "Procura produto, SKU ou cliente. Ex.: /buscar menzerna"],
  ["resumo", "Números do dia (pedidos, unidades, etiquetas)"],
  ["atualizar", "Puxa do Mercado Livre as vendas que faltarem"],
  ["pagina", "Link da página de pedidos"],
  ["ajuda", "Mostra os comandos"],
];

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
const send = (res, code, obj) => {
  res.statusCode = code;
  res.setHeader("Content-Type", "application/json");
  res.end(JSON.stringify(obj));
};

async function separacaoDoDia(dia, titulo, tipo) {
  const todos = await listarAbertos();
  const doDia = filtrar(todos.filter((p) => pendente(p) && (dia === "atrasados" ? p.despachar_ate < diaSP() : p.despachar_ate === dia)), { tipo });
  const grupos = agregar(doDia);
  const locais = await locaisPorSku(grupos.flatMap((g) => g.produtos.map((x) => x.sku)));
  let texto = textoSeparacao(titulo, grupos, doDia, locais);
  // Avisa atraso junto com o "hoje"
  if (dia === diaSP()) {
    const atrasados = todos.filter((p) => pendente(p) && p.despachar_ate && p.despachar_ate < dia);
    if (atrasados.length) texto = `🚨 <b>${atrasados.length} pedido(s) ATRASADO(S)</b> — veja /pendentes\n\n` + texto;
  }
  return texto;
}

async function responder(cmd, arg) {
  const hoje = diaSP();
  switch (cmd) {
    case "start":
    case "ajuda":
    case "help":
      return { texto: "🤖 <b>Bot de expedição Kaixeiro</b>\nAviso cada venda Flex e Agência aqui no grupo.\n\n" + COMANDOS.map(([c, d]) => `/${c} — ${esc(d)}`).join("\n") };

    case "id":
      return null; // tratado antes (funciona em qualquer chat)

    case "hoje":
      return { texto: await separacaoDoDia(hoje, `📦 <b>SEPARAÇÃO — HOJE (${hoje.slice(8)}/${hoje.slice(5, 7)})</b>`, arg && /flex|agen/i.test(arg) ? (/flex/i.test(arg) ? "flex" : "agencia") : null), extra: botaoPagina(`?dia=${hoje}`) };

    case "amanha":
    case "amanhã":
    case "proximo": {
      const dia = proximoDia(await listarAbertos(), hoje);
      return { texto: await separacaoDoDia(dia, `🌙 <b>PRÓXIMO DESPACHO — ${esc(rotuloDia(dia, hoje).toUpperCase())} (${dia.slice(8)}/${dia.slice(5, 7)})</b>\n<i>Etiquetas podem ainda não estar liberadas: dá para separar e embalar antes.</i>`), extra: botaoPagina(`?dia=${dia}`) };
    }

    case "pendentes": {
      const ps = (await listarAbertos()).filter(pendente);
      return { texto: textoPedidos("📋 <b>PENDENTES (não despachados)</b>", ps), extra: botaoPagina("?dia=todos") };
    }

    case "flex":
    case "agencia":
    case "agência": {
      const tipo = cmd === "flex" ? "flex" : "agencia";
      const ps = filtrar((await listarAbertos()).filter(pendente), { tipo });
      return { texto: textoPedidos(tipo === "flex" ? "🏍️ <b>FLEX PENDENTES</b>" : "📮 <b>AGÊNCIA PENDENTES</b>", ps) };
    }

    case "marca": {
      if (!arg) return { texto: "Diga a marca. Ex.: <code>/marca cadillac</code>" };
      const ps = filtrar((await listarAbertos()).filter(pendente), { marca: arg });
      // Pedido com produto de outra marca junto: mostra só os produtos da marca pedida.
      const grupos = agregar(ps).filter((g) => g.marca.toLowerCase().includes(arg.toLowerCase()));
      const locais = await locaisPorSku(grupos.flatMap((g) => g.produtos.map((x) => x.sku)));
      return { texto: textoSeparacao(`🏷️ <b>MARCA: ${esc(arg.toUpperCase())}</b> (todos os pendentes)`, grupos, ps, locais) };
    }

    case "buscar":
    case "busca": {
      if (!arg) return { texto: "Diga o que procurar. Ex.: <code>/buscar cera</code> ou o nome do cliente." };
      const ps = filtrar(await listarAbertos(), { busca: arg });
      return { texto: textoPedidos(`🔎 <b>BUSCA: ${esc(arg)}</b>`, ps, 25) };
    }

    case "resumo": {
      const todos = await listarAbertos();
      const prox = proximoDia(todos, hoje);
      const conta = (ps) => {
        const p = ps.filter(pendente);
        return {
          n: p.length, un: p.reduce((s, x) => s + (x.unidades || 0), 0),
          flex: p.filter((x) => x.logistic_type === "self_service").length,
          lib: p.filter((x) => x.ml_status === "ready_to_ship").length,
          sep: p.filter((x) => (x.itens || []).every((i) => (x.separados || []).includes(i.chave))).length,
        };
      };
      const h = conta(todos.filter((p) => p.despachar_ate === hoje));
      const a = conta(todos.filter((p) => p.despachar_ate === prox));
      const atr = todos.filter((p) => pendente(p) && p.despachar_ate < hoje).length;
      const desp = todos.filter((p) => p.despachar_ate === hoje && !pendente(p) && !p.cancelado).length;
      const bloco = (t, c) => `<b>${t}</b>\n${c.n} pedidos · ${c.un} unidades (🏍️ ${c.flex} Flex · 📮 ${c.n - c.flex} Agência)\n🟢 ${c.lib} com etiqueta liberada · ✅ ${c.sep} separados`;
      return {
        texto: [`📊 <b>RESUMO</b>`, "", bloco("Hoje", h), `🚚 ${desp} já despachados hoje`, "", bloco(`Próximo despacho (${esc(rotuloDia(prox, hoje))})`, a), atr ? `\n🚨 ${atr} atrasado(s)` : ""].join("\n"),
        extra: botaoPagina(""),
      };
    }

    case "atualizar":
    case "sincronizar": {
      const r = await sincronizar({ dias: 4, semAviso: true });
      for (const p of r.cancelados) await enviarParaGrupo(textoCancelado(p)).catch(() => {});
      return { texto: `🔄 Atualizado com o Mercado Livre.\n${r.novos} venda(s) que faltavam · ${r.atualizados} status atualizados${r.cancelados.length ? ` · ${r.cancelados.length} cancelada(s)` : ""}${r.faltou ? `\n⚠️ Faltou processar ${r.faltou}; rode /atualizar de novo.` : ""}` };
    }

    case "pagina":
    case "página":
    case "link": {
      const url = linkPagina("");
      return { texto: url ? `🔗 ${esc(url)}` : "APP_URL não configurado no Vercel.", extra: botaoPagina("") };
    }

    default:
      return { texto: `Não conheço /${esc(cmd)}. Digite /ajuda para ver os comandos.` };
  }
}

module.exports = async (req, res) => {
  try {
    const url = new URL(req.url, "http://x");

    // Configuração única: liga o webhook do Telegram neste endereço e cria o menu de comandos.
    if (req.method === "GET") {
      const senha = url.searchParams.get("configurar");
      if (!senha || senha !== TELEGRAM_WEBHOOK_SECRET) return send(res, 200, { ok: true });
      const host = req.headers["x-forwarded-host"] || req.headers.host;
      const alvo = `https://${host}/api/telegram`;
      await tg("setWebhook", { url: alvo, secret_token: TELEGRAM_WEBHOOK_SECRET, allowed_updates: ["message"], drop_pending_updates: true });
      await tg("setMyCommands", { commands: COMANDOS.map(([command, description]) => ({ command, description })) });
      const info = await tg("getWebhookInfo", {});
      return send(res, 200, { ok: true, webhook: info.url, pendentes: info.pending_update_count, comandos: COMANDOS.length });
    }

    if (req.method !== "POST") return send(res, 405, { ok: false });
    if (!TELEGRAM_WEBHOOK_SECRET || req.headers["x-telegram-bot-api-secret-token"] !== TELEGRAM_WEBHOOK_SECRET) {
      return send(res, 401, { ok: false });
    }

    const upd = await readBody(req);
    const msg = upd.message;
    const texto = String(msg?.text || "").trim();
    if (!msg || !texto.startsWith("/")) return send(res, 200, { ok: true });

    const chatId = String(msg.chat.id);
    const [bruto, ...resto] = texto.split(/\s+/);
    const cmd = bruto.slice(1).split("@")[0].toLowerCase();
    const arg = resto.join(" ").trim();

    // /id funciona em qualquer conversa: é como se descobre o TELEGRAM_CHAT_ID do grupo.
    if (cmd === "id") {
      await enviar(chatId, `ID deste chat: <code>${esc(chatId)}</code>\nColoque em TELEGRAM_CHAT_ID no Vercel.`);
      return send(res, 200, { ok: true });
    }
    // Só o(s) grupo(s) autorizado(s) vê(em) pedidos e nomes de clientes.
    if (!chatsPermitidos().includes(chatId)) {
      await enviar(chatId, "Este chat não está autorizado. Peça para adicionar o ID dele (/id) no TELEGRAM_CHAT_ID.");
      return send(res, 200, { ok: true });
    }

    try {
      const r = await responder(cmd, arg);
      if (r) await enviar(chatId, r.texto, { reply_to_message_id: msg.message_id, ...(r.extra || {}) });
    } catch (e) {
      console.error("telegram comando", cmd, e.message);
      await enviar(chatId, `⚠️ Erro em /${esc(cmd)}: ${esc(e.message)}`).catch(() => {});
    }
    // Sempre 200: se não, o Telegram repete a mesma mensagem várias vezes.
    return send(res, 200, { ok: true });
  } catch (e) {
    console.error("telegram erro:", e.message);
    return send(res, 200, { ok: false });
  }
};
