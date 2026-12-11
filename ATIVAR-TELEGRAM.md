# Ativar a aba Pedidos + bot do Telegram

Construído em 10/12/2026. Leva uns 15 minutos. Faça na ordem.

## O que foi feito

| Arquivo | Para quê |
|---|---|
| `supabase-expedicao.sql` | Cria a tabela `expedicao_pedidos` (+ 2 auxiliares) |
| `api/_expedicao.js` | Lê o envio no ML (itens, marca, **prazo de despacho**, liberação da etiqueta), sincroniza, soma a lista de separação |
| `api/_telegram.js` | Envia mensagens e monta os textos |
| `api/ml-webhook.js` | **Alterado:** agora grava cada venda Flex/Agência e avisa no Telegram. Também escuta o tópico `shipments` (etiqueta liberada, impressa, despachada, cancelada). O WhatsApp (Z-API) continua funcionando se as variáveis `ZAPI_*` existirem |
| `api/telegram.js` | Comandos do bot |
| `api/expedicao.js` | Dados da página |
| `public/expedicao.html` | Aba **Pedidos** (nova, entre Bancada e Full) |
| `api/_ml.js`, `index.html`, `full.html`, `sw.js`, `vercel.json` | Pequenos ajustes (prazo no envio, aba nova, tempo das funções) |

## 1. Supabase

SQL Editor → New query → cole todo o `supabase-expedicao.sql` → **Run**.

## 2. Criar o bot

1. No Telegram, abra o **@BotFather** → `/newbot` → escolha nome e usuário (ex.: `KaixeiroExpedicaoBot`).
2. Ele responde com o **token** (`123456:ABC...`). Não mande para ninguém.
3. Crie o grupo da equipe e **adicione o bot** no grupo.

## 3. Variáveis no Vercel

Projeto → Settings → Environment Variables (Production):

| Nome | Valor |
|---|---|
| `TELEGRAM_BOT_TOKEN` | o token do BotFather |
| `TELEGRAM_WEBHOOK_SECRET` | uma senha que você inventa, só letras e números (ex.: `kx7Qm29ab`) |
| `APP_URL` | o endereço do site, ex.: `https://kaixeiro-packing-scanner.vercel.app` |
| `TELEGRAM_CHAT_ID` | deixe para o passo 5 |

## 4. Publicar

Commit e push na `main` (o Vercel publica sozinho).

## 5. Ligar o bot

1. No navegador, abra: `https://SEU-SITE/api/telegram?configurar=SUA_SENHA`
   Deve aparecer `"ok": true` com o endereço do webhook.
2. No grupo, digite **`/id`**. O bot responde com um número tipo `-1001234567890`.
3. Coloque esse número em `TELEGRAM_CHAT_ID` no Vercel e faça **Redeploy** (variável nova só vale depois de publicar de novo).
4. No grupo, digite `/ajuda`.

## 6. Avisos do Mercado Livre

developers.mercadolivre.com.br → Minhas aplicações → o app da Kaixeiro → editar:

- **URL de retornos de notificações:** `https://SEU-SITE/api/ml-webhook` (provavelmente já está)
- **Tópicos:** marque **Orders (orders_v2)** e **Shipments**

## 7. Testar

1. Abra a aba **Pedidos** no celular. Na primeira abertura ela puxa do ML as vendas dos últimos 4 dias (sem mandar mensagem delas no grupo).
2. No grupo: `/hoje`, `/amanha`, `/resumo`.
3. A próxima venda Flex/Agência chega sozinha no grupo.

## Comandos

| Comando | O que faz |
|---|---|
| `/hoje` | Lista de separação de hoje, somada por produto e agrupada por marca, com o local do mapa do estoque. `/hoje flex` só Flex |
| `/amanha` | Mesma lista do próximo despacho (pula fim de semana sozinho) — para embalar no fim do turno |
| `/pendentes` | Tudo que não foi despachado |
| `/flex`, `/agencia` | Pendentes de cada tipo, pedido a pedido |
| `/marca cadillac` | Pendentes de uma marca |
| `/buscar termo` | Procura produto, SKU, cliente ou número do envio |
| `/resumo` | Números de hoje e do próximo despacho |
| `/atualizar` | Puxa do ML o que faltar |
| `/pagina` | Link da página |
| `/id` | Mostra o ID do chat |

Para criar um comando novo: adicione na lista `COMANDOS` e um `case` em `responder()` em `api/telegram.js`.

## Como o "amanhã" funciona

O ML informa, em cada envio, a **data-limite para despachar** (`estimated_handling_limit`), mesmo
quando a etiqueta ainda não foi liberada (status `buffered`). A página e o bot usam essa data. A
etiqueta mostra "libera dd/mm hh:mm" até o ML liberar. Para separar e embalar antes, não precisa
dela: a etiqueta é colada de manhã, pelo scanner da Bancada.

## Segurança

- Só o(s) grupo(s) em `TELEGRAM_CHAT_ID` recebem pedidos e nomes de clientes; em outros chats o bot só responde `/id`.
- O endereço `/api/telegram` só aceita mensagens com a senha `TELEGRAM_WEBHOOK_SECRET`, que o Telegram envia.
- A página de pedidos fica no mesmo site da Bancada, com o mesmo acesso de hoje.
