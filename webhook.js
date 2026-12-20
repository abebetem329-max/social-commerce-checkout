import express from "express";
import crypto from "crypto";
import pg from "pg";

const { Pool } = pg;
const app = express();

app.use(express.json({
  verify: (req, _res, buf) => {
    req.rawBody = buf;
  }
}));

const dbUrl = new URL(process.env.DATABASE_URL);
dbUrl.searchParams.delete("sslmode");
dbUrl.searchParams.delete("uselibpqcompat");

const pool = new Pool({
  connectionString: dbUrl.toString(),
  ssl: { rejectUnauthorized: false }
});

function verifyChapaSignature(req) {
  const secret = process.env.CHAPA_WEBHOOK_SECRET;
  if (!secret) return false;
  const sig = req.headers["x-chapa-signature"] || req.headers["chapa-signature"];
  if (!sig) return false;
  const expected = crypto.createHmac("sha256", secret).update(req.rawBody).digest("hex");
  return crypto.timingSafeEqual(Buffer.from(String(sig)), Buffer.from(expected));
}

app.post("/webhooks/payments/:provider", async (req, res) => {
  const provider = req.params.provider.toLowerCase();
  if (!["chapa", "telebirr"].includes(provider)) {
    return res.status(400).json({ error: "Unsupported provider" });
  }

  if (provider === "chapa" && !verifyChapaSignature(req)) {
    return res.status(401).json({ error: "Invalid signature" });
  }

  const txRef = req.body.tx_ref || req.body.transaction_ref || req.body.outTradeNo;
  const status = String(req.body.status || req.body.tradeStatus || "").toLowerCase();
  const amount = Number(req.body.amount || req.body.totalAmount || 0);

  if (!txRef || amount <= 0) {
    return res.status(400).json({ error: "Invalid webhook payload" });
  }

  if (!["success", "paid", "completed"].includes(status)) {
    return res.status(200).json({ ignored: true, status });
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const existing = await client.query(
      `SELECT id, escrow_status, order_id FROM payments WHERE transaction_ref = $1 FOR UPDATE`,
      [txRef]
    );

    if (existing.rows.length === 0) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "Payment record not found for tx_ref" });
    }

    const payment = existing.rows[0];
    if (payment.escrow_status !== "pending") {
      await client.query("COMMIT");
      return res.status(200).json({ ok: true, idempotent: true });
    }

    const orderRes = await client.query(
      `SELECT o.id, o.store_id, s.owner_id
       FROM orders o
       JOIN stores s ON s.id = o.store_id
       WHERE o.id = $1`,
      [payment.order_id]
    );
    if (orderRes.rows.length === 0) {
      throw new Error("Order not found for payment");
    }

    const { owner_id: vendorOwnerId } = orderRes.rows[0];

    await client.query(
      `UPDATE payments
       SET escrow_status = 'held', provider = $1, paid_at = CURRENT_TIMESTAMP
       WHERE id = $2`,
      [provider, payment.id]
    );

    await client.query(
      `INSERT INTO wallets (user_id, available_balance, pending_escrow_balance, updated_at)
       VALUES ($1, 0.00, $2, CURRENT_TIMESTAMP)
       ON CONFLICT (user_id) DO UPDATE
       SET pending_escrow_balance = wallets.pending_escrow_balance + $2,
           updated_at = CURRENT_TIMESTAMP`,
      [vendorOwnerId, amount]
    );

    await client.query(
      `UPDATE orders SET order_status = 'confirmed' WHERE id = $1`,
      [payment.order_id]
    );

    await client.query("COMMIT");
    return res.status(200).json({ ok: true, tx_ref: txRef, escrow_status: "held" });
  } catch (err) {
    await client.query("ROLLBACK");
    console.error("Webhook error:", err);
    return res.status(500).json({ error: "Failed to process payment webhook" });
  } finally {
    client.release();
  }
});

app.listen(process.env.PORT || 3000, () => {
  console.log("Payment webhook server running");
});
