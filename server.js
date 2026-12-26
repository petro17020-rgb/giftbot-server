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
const ADMIN_ID = 8778610229; // твій Telegram ID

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
        balance INTEGER NOT NULL DEFAULT 0,
        spins INTEGER NOT NULL DEFAULT 0,
        last_claim TIMESTAMPTZ
      )
    `);
    await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS spins INTEGER NOT NULL DEFAULT 0`);
    await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS last_claim TIMESTAMPTZ`);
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
    `INSERT INTO users (user_id, balance, spins)
     VALUES ($1, GREATEST(0, $2), CASE WHEN $2 < 0 THEN 1 ELSE 0 END)
     ON CONFLICT (user_id) DO UPDATE
     SET balance = GREATEST(0, users.balance + $2),
         spins = CASE WHEN $2 < 0 THEN users.spins + 1 ELSE users.spins END
     RETURNING balance, spins`,
    [Number(userId), Number(delta)]
  );
  return res.rows[0] ? res.rows[0].balance : 0;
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

  // /start — баланс бота бачить лише адмін
  bot.onText(/\/start/, async (msg) => {
    if (msg.from.id === ADMIN_ID) {
      try {
        const result = await bot._request("getMyStarBalance", {});
        bot.sendMessage(msg.chat.id, `👋 Привіт, адмін! Баланс бота: ⭐️ ${result.amount} Stars`);
      } catch (err) {
        bot.sendMessage(msg.chat.id, "Не вдалося отримати баланс бота: " + err.message);
      }
    } else {
      bot.sendMessage(msg.chat.id, "👋 Привіт! Натисни кнопку «Open» знизу, щоб відкрити гру 🎰");
    }
  });

  // /stars — тільки для адміна
  bot.onText(/\/stars/, async (msg) => {
    if (msg.from.id !== ADMIN_ID) return;
    try {
      const result = await bot._request("getMyStarBalance", {});
      bot.sendMessage(msg.chat.id, "⭐️ Баланс бота: " + result.amount + " Stars");
    } catch (err) {
      bot.sendMessage(msg.chat.id, "Помилка: " + err.message);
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

// --- ЗАВДАННЯ ---
app.get("/tasks/:userId", async (req, res) => {
  try {
    const userId = Number(req.params.userId);
    const r = await pool.query(
      `SELECT spins, last_claim,
              EXTRACT(EPOCH FROM (last_claim + interval '24 hours' - NOW())) AS remaining
       FROM users WHERE user_id = $1`,
      [userId]
    );
    const row = r.rows[0];
    const spins = row ? row.spins : 0;
    let remaining = row && row.remaining ? Math.ceil(Number(row.remaining)) : 0;
    if (remaining < 0) remaining = 0;
    const canClaim = spins >= 7 && remaining === 0;
    res.json({ ok: true, spins, remaining, canClaim });
  } catch (err) {
    res.json({ ok: false, error: err.message });
  }
});

app.post("/claim-task", async (req, res) => {
  try {
    const { userId } = req.body;
    if (!userId) return res.json({ ok: false, error: "Missing userId" });
    const reward = Math.floor(Math.random() * 6) + 5; // 5..10
    const r = await pool.query(
      `UPDATE users
       SET spins = spins - 7,
           balance = balance + $2,
           last_claim = NOW()
       WHERE user_id = $1
         AND spins >= 7
         AND (last_claim IS NULL OR last_claim <= NOW() - interval '24 hours')
       RETURNING balance, spins,
                 EXTRACT(EPOCH FROM (last_claim + interval '24 hours' - NOW())) AS remaining`,
      [Number(userId), reward]
    );
    if (r.rows.length === 0) {
      const info = await pool.query(
        `SELECT spins,
                EXTRACT(EPOCH FROM (last_claim + interval '24 hours' - NOW())) AS remaining
         FROM users WHERE user_id = $1`,
        [Number(userId)]
      );
      const row = info.rows[0] || { spins: 0, remaining: 0 };
      let remaining = row.remaining ? Math.ceil(Number(row.remaining)) : 0;
      if (remaining < 0) remaining = 0;
      return res.json({
        ok: false,
        error: row.spins < 7 ? "Потрібно 7 прокрутів" : "Нагорода ще не готова",
        spins: row.spins || 0,
        remaining
      });
    }
    const row = r.rows[0];
    let remaining = row.remaining ? Math.ceil(Number(row.remaining)) : 0;
    if (remaining < 0) remaining = 0;
    res.json({
      ok: true,
      reward,
      balance: row.balance,
      spins: row.spins,
      remaining
    });
  } catch (err) {
    res.json({ ok: false, error: err.message });
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, "0.0.0.0", () => console.log("Server running on port " + PORT));
