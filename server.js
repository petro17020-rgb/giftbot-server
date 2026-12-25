const express = require("express");
const TelegramBot = require("node-telegram-bot-api");
const { Pool } = require("pg");

const app = express();
app.use(express.json());

app.use((req, res, next) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  if (req.method === "OPTIONS") return res.sendStatus(200);
  next();
});

const BOT_TOKEN = process.env.BOT_TOKEN;
const DATABASE_URL = process.env.DATABASE_URL;

let pool = null;
if (DATABASE_URL) {
  pool = new Pool({
    connectionString: DATABASE_URL,
    ssl: { rejectUnauthorized: false }
  });
} else {
  console.error("DATABASE_URL is missing");
}

async function initDb() {
  if (!pool) return;
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS users (
        user_id BIGINT PRIMARY KEY,
        balance INTEGER NOT NULL DEFAULT 0
      )
    `);
    console.log("DB ready");
  } catch (e) {
    console.error("DB init error:", e.message);
  }
}
initDb();

async function getBalance(userId) {
  if (!pool) return 0;
  const res = await pool.query("SELECT balance FROM users WHERE user_id = $1", [Number(userId)]);
  return res.rows[0] ? res.rows[0].balance : 0;
}

async function changeBalance(userId, delta) {
  if (!pool) return 0;
  const res = await pool.query(
    `INSERT INTO users (user_id, balance) VALUES ($1, $2)
     ON CONFLICT (user_id) DO UPDATE
     SET balance = GREATEST(0, users.balance + EXCLUDED.balance)
     RETURNING balance`,
    [Number(userId), Number(delta)]
  );
  return res.rows[0].balance;
}

let bot = null;
if (BOT_TOKEN) {
  bot = new TelegramBot(BOT_TOKEN, { polling: true });
  bot.on("polling_error", (err) => console.error("Polling error:", err.message));

  bot.on("successful_payment", async (msg) => {
    try {
      const payload = JSON.parse(msg.successful_payment.invoice_payload);
      const newBal = await changeBalance(payload.userId, Number(payload.amount));
      console.log("Payment success:", payload.userId, payload.amount, "new balance:", newBal);
    } catch (e) {
      console.error("Payment error:", e.message);
    }
  });
}

app.get("/", (req, res) => res.send("OK"));
app.get("/health", (req, res) => res.send("OK"));

app.get("/available-gifts", async (req, res) => {
  try {
    if (!bot) return res.json({ ok: false, error: "BOT_TOKEN missing" });
    const data = await bot._request("getAvailableGifts", {});
    res.json({ ok: true, data });
  } catch (err) {
    res.json({ ok: false, error: err.message });
  }
});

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
    res.json({ ok: false, error: err.message });
  }
});

app.post("/create-invoice", async (req, res) => {
  try {
    if (!bot) return res.json({ ok: false, error: "BOT_TOKEN missing" });
    const { userId, amount } = req.body;
    const amt = Number(amount);
    if (!userId || !amt || amt < 1) return res.json({ ok: false, error: "Invalid params" });
    const link = await bot.createInvoiceLink(
      "Поповнення зірок",
      "Поповнення балансу Telegram Stars",
      JSON.stringify({ userId: Number(userId), amount: amt }),
      "",
      "XTR",
      [{ label: "Зірки", amount: amt }]
    );
    res.json({ ok: true, link });
  } catch (err) {
    res.json({ ok: false, error: err.message });
  }
});

app.get("/balance/:userId", async (req, res) => {
  try {
    const bal = await getBalance(req.params.userId);
    res.json({ ok: true, balance: bal });
  } catch (err) {
    res.json({ ok: false, error: err.message });
  }
});

app.post("/update-balance", async (req, res) => {
  try {
    const { userId, delta } = req.body;
    if (!userId || typeof delta !== "number") return res.json({ ok: false, error: "Invalid params" });
    const bal = await changeBalance(userId, delta);
    res.json({ ok: true, balance: bal });
  } catch (err) {
    res.json({ ok: false, error: err.message });
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, "0.0.0.0", () => console.log("Server running on port " + PORT));
