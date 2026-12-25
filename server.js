const express = require("express");
const TelegramBot = require("node-telegram-bot-api");

const app = express();
app.use(express.json());

const BOT_TOKEN = process.env.BOT_TOKEN;
if (!BOT_TOKEN) {
  console.error("BOT_TOKEN is missing");
}

let bot = null;
if (BOT_TOKEN) {
  bot = new TelegramBot(BOT_TOKEN, { polling: true });
  bot.on("polling_error", (err) => {
    console.error("Telegram polling error:", err.code, err.message);
  });
  bot.on("error", (err) => {
    console.error("Telegram error:", err.message);
  });

  bot.on("successful_payment", (msg) => {
    const payload = JSON.parse(msg.successful_payment.invoice_payload);
    balances[payload.userId] = (balances[payload.userId] || 0) + payload.amount;
    console.log("Payment success:", payload.userId, payload.amount);
  });
}

const balances = {};

app.get("/", (req, res) => res.send("OK"));
app.get("/health", (req, res) => res.send("OK"));

app.post("/create-invoice", async (req, res) => {
  try {
    if (!bot) return res.json({ ok: false, error: "BOT_TOKEN missing" });
    const { userId, amount } = req.body;
    const link = await bot.createInvoiceLink(
      "Поповнення зірок",
      "Поповнення балансу Telegram Stars",
      JSON.stringify({ userId, amount }),
      "",
      "XTR",
      [{ label: "Зірки", amount: Number(amount) }]
    );
    res.json({ ok: true, link });
  } catch (err) {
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
