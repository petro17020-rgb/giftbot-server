const express = require("express");
const TelegramBot = require("node-telegram-bot-api");

const app = express();
app.use(express.json());

const BOT_TOKEN = process.env.BOT_TOKEN;
const bot = new TelegramBot(BOT_TOKEN, { polling: true });

const balances = {};

app.post("/create-invoice", async (req, res) => {
  try {
    const { userId, amount } = req.body;
    const link = await bot.createInvoiceLink(
      "Поповнення зірок",
      "Поповнення балансу Telegram Stars",
      JSON.stringify({ userId, amount }),
      "",
      "XTR",
      [{ label: "Зірки", amount: amount * 1 }]
    );
    res.json({ ok: true, link });
  } catch (err) {
    res.json({ ok: false, error: err.message });
  }
});

bot.on("successful_payment", (msg) => {
  const payload = JSON.parse(msg.successful_payment.invoice_payload);
  const userId = payload.userId;
  const amount = payload.amount;
  balances[userId] = (balances[userId] || 0) + amount;
  console.log("Payment success:", userId, amount);
});

app.get("/balance/:userId", (req, res) => {
  const userId = req.params.userId;
  res.json({ balance: balances[userId] || 0 });
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log("Server running on port " + PORT));
