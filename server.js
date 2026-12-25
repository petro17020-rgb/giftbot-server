const express = require("express");
const TelegramBot = require("node-telegram-bot-api");

const app = express();
app.use(express.json());

// Дозволяємо запити з GitHub Pages (CORS)
app.use((req, res, next) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  if (req.method === "OPTIONS") return res.sendStatus(200);
  next();
});

const BOT_TOKEN = process.env.BOT_TOKEN;
if (!BOT_TOKEN) console.error("BOT_TOKEN is missing");

const balances = {};
let bot = null;

if (BOT_TOKEN) {
  bot = new TelegramBot(BOT_TOKEN, { polling: true });
  bot.on("polling_error", (err) => console.error("Polling error:", err.message));

  bot.on("successful_payment", (msg) => {
    try {
      const payload = JSON.parse(msg.successful_payment.invoice_payload);
      balances[payload.userId] = (balances[payload.userId] || 0) + Number(payload.amount);
      console.log("Payment success:", payload.userId, payload.amount);
    } catch (e) {
      console.error("Payment parse error:", e.message);
    }
  });
}

app.get("/", (req, res) => res.send("OK"));

// 1. Отримати список подарунків, доступних боту
app.get("/available-gifts", async (req, res) => {
  try {
    if (!bot) return res.json({ ok: false, error: "BOT_TOKEN missing" });
    const data = await bot._request("getAvailableGifts", {});
    res.json({ ok: true, data });
  } catch (err) {
    console.error("getAvailableGifts error:", err.message);
    res.json({ ok: false, error: err.message });
  }
});

// 2. Надіслати реальний подарунок користувачу
app.post("/send-gift", async (req, res) => {
  try {
    if (!bot) return res.json({ ok: false, error: "BOT_TOKEN missing" });
    const { userId, giftId, text } = req.body;
    if (!userId || !giftId) return res.json({ ok: false, error: "Missing params" });

    const result = await bot._request("sendGift", {
      user_id: Number(userId),
      gift_id: giftId,
      text: text || "Твій виграш із Random Gift! 🎉"
    });
    res.json({ ok: true, result });
  } catch (err) {
    console.error("sendGift error:", err.message);
    res.json({ ok: false, error: err.message });
  }
});

// 3. Поповнення зірок
app.post("/create-invoice", async (req, res) => {
  try {
    if (!bot) return res.json({ ok: false, error: "BOT_TOKEN missing" });
    const { userId, amount } = req.body;
    const amt = Number(amount);
    if (!userId || !amt || amt < 1) return res.json({ ok: false, error: "Invalid params" });

    const link = await bot.createInvoiceLink(
      "Поповнення зірок",
      "Поповнення балансу Telegram Stars",
      JSON.stringify({ userId: userId, amount: amt }),
      "",
      "XTR",
      [{ label: "Зірки", amount: amt }]
    );
    res.json({ ok: true, link });
  } catch (err) {
    console.error("Invoice error:", err.message);
    res.json({ ok: false, error: err.message });
  }
});

app.get("/balance/:userId", (req, res) => {
  res.json({ balance: balances[req.params.userId] || 0 });
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, "0.0.0.0", () => {
  console.log("Server running on port " + PORT);
});
