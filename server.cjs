require('dotenv').config();
const express = require('express');
const path = require("path");
const crypto = require('crypto');
const { Pool } = require('pg');
const { sendSms } = require('./sms.cjs');

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));

function buildPgConfig(rawUrl) {
  const url = new URL(rawUrl);
  url.searchParams.delete('sslmode');
  url.searchParams.delete('sslrootcert');
  return {
    connectionString: url.toString(),
    ssl: { rejectUnauthorized: false },
  };
}

const pool = new Pool(buildPgConfig(process.env.DATABASE_URL));
const OTP_SECRET = process.env.OTP_SECRET || 'change_this_dev_secret';

function hashOtp(code) {
  return crypto.createHmac('sha256', OTP_SECRET).update(String(code)).digest('hex');
}

app.post('/checkout/send-otp', async (req, res) => {
  try {
    const { order_number, phone } = req.body;
    if (!order_number || !phone) {
      return res.status(400).json({ error: 'order_number እና phone ያስፈልጋሉ' });
    }

    const orderRes = await pool.query(
      'SELECT id, order_number, total_amount, order_status FROM orders WHERE order_number = $1',
      [order_number]
    );
    if (orderRes.rowCount === 0) {
      return res.status(404).json({ error: 'ትዕዛዙ አልተገኘም' });
    }

    const order = orderRes.rows[0];
    const otpCode = String(crypto.randomInt(100000, 999999));
    const otpHash = hashOtp(otpCode);
    const expiresAt = new Date(Date.now() + 1 * 60 * 1000);

    await pool.query(
      `INSERT INTO payment_otps (order_id, phone, otp_hash, expires_at)
       VALUES ($1, $2, $3, $4)`,
      [order.id, phone, otpHash, expiresAt]
    );

    await sendSms(
      phone,
      `የክፍያ ማረጋገጫ OTP ለ ${order.order_number || order_number} (${order.total_amount} ብር): ${otpCode} (በ5 ደቂቃ ያበቃል)`
    );

      const isConsoleMode = (process.env.SMS_PROVIDER || "").trim().toLowerCase() === "console";
      return res.json({
        ok: true,
        message: isConsoleMode ? "OTP generated (console mode)" : "OTP ተልኳል::",
        expires_at: expiresAt,
        ...(isConsoleMode ? { dev_otp: otpCode } : {})
      });
    let smsResult = null;
    try {
      smsResult = await sendSmsOtp(phone, otpCode);
    } catch (smsErr) {
      console.error('[SMS send failed]', smsErr && smsErr.message ? smsErr.message : smsErr);
      return res.status(502).json({
        ok: false,
        error: 'SMS delivery failed',
        detail: smsErr && smsErr.message ? smsErr.message : String(smsErr),
      });
    }
    res.json({
      ok: true,
      message: 'OTP ተልኳል (በserver.log ይመልከቱ)',
      expires_at: expiresAt,
    });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ ok: false, error: 'OTP መላክ አልተሳካም' });
  }
});


app.post('/checkout/verify-otp', async (req, res) => {
  try {
    const { order_number, phone, otp } = req.body || {};
    if (!order_number || !phone || !otp) {
      return res.status(400).json({ ok: false, error: 'order_number, phone, and otp are required' });
    }
    const orderRes = await pool.query('SELECT id FROM orders WHERE order_number = $1', [order_number]);
    if (!orderRes.rows.length) {
      return res.status(404).json({ ok: false, error: 'Order not found' });
    }
    const orderId = orderRes.rows[0].id;
    const otpRes = await pool.query(
      'SELECT id, otp_hash, expires_at, is_verified FROM payment_otps WHERE order_id = $1 AND phone = $2 ORDER BY id DESC LIMIT 1',
      [orderId, phone]
    );
    if (!otpRes.rows.length) {
      return res.status(400).json({ ok: false, verified: false, error: 'OTP not found' });
    }
    const row = otpRes.rows[0];
    if (new Date(row.expires_at) < new Date()) {
      return res.status(400).json({ ok: false, verified: false, error: 'OTP expired' });
    }
    const rawOtp = String(otp || '').trim();
      const incomingHash = typeof hashOtp === 'function' ? hashOtp(rawOtp) : null;
      const matchesHash = Boolean(row.otp_hash && incomingHash && incomingHash === row.otp_hash);
      const matchesCode = Boolean(row.otp_code && String(row.otp_code).trim() === rawOtp);
      if (!matchesHash && !matchesCode) {
        await pool.query('UPDATE payment_otps SET attempts = COALESCE(attempts, 0) + 1 WHERE id = $1', [row.id]);
        return res.status(400).json({ ok: false, verified: false, error: 'Invalid OTP' });
      }
    await pool.query('UPDATE payment_otps SET is_verified = true WHERE id = $1', [row.id]);
    return res.json({ ok: true, verified: true, order_number });
  } catch (err) {
    console.error('verify-otp error:', err);
    return res.status(500).json({ ok: false, error: 'OTP verification failed' });
  }
});

app.post('/checkout/verify-and-pay', async (req, res) => {
  const client = await pool.connect();
  try {
    const { order_number, phone, otp_code, provider = 'telebirr', account_ref } = req.body;
    if (!order_number || !phone || !otp_code || !account_ref) {
      return res.status(400).json({
        error: 'order_number, phone, otp_code እና account_ref ያስፈልጋሉ',
      });
    }

    await client.query('BEGIN');

    const orderRes = await client.query(
      'SELECT id, total_amount FROM orders WHERE order_number = $1 FOR UPDATE',
      [order_number]
    );
    if (orderRes.rowCount === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'ትዕዛዙ አልተገኘም' });
    }
    const order = orderRes.rows[0];

    const otpRes = await client.query(
      `SELECT id, otp_hash, expires_at, attempts, is_verified
       FROM payment_otps
       WHERE order_id = $1 AND phone = $2
       ORDER BY created_at DESC
       LIMIT 1
       FOR UPDATE`,
      [order.id, phone]
    );

    if (otpRes.rowCount === 0) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'OTP አልተላከም' });
    }

    const otpRow = otpRes.rows[0];
    if (otpRow.is_verified) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'ይህ OTP ቀድሞ ጥቅም ላይ ውሏል' });
    }
    if (new Date(otpRow.expires_at) < new Date()) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'OTP ጊዜው አልፎበታል' });
    }
    if (otpRow.attempts >= 5) {
      await client.query('ROLLBACK');
      return res.status(429).json({ error: 'የሙከራ ገደብ አልፏል' });
    }

    const incomingHash = hashOtp(otp_code);
    const valid = crypto.timingSafeEqual(
      Buffer.from(otpRow.otp_hash, 'hex'),
      Buffer.from(incomingHash, 'hex')
    );

    if (!valid) {
      await client.query(
        'UPDATE payment_otps SET attempts = attempts + 1 WHERE id = $1',
        [otpRow.id]
      );
      await client.query('COMMIT');
      return res.status(401).json({ error: 'የተሳሳተ OTP ነው' });
    }

    await client.query(
      'UPDATE payment_otps SET is_verified = TRUE WHERE id = $1',
      [otpRow.id]
    );

    const paymentRes = await client.query(
      `INSERT INTO payments (order_id, provider, tx_ref, amount, status, paid_at)
         VALUES ($1, $2, $3, $4, 'HELD', NOW())
         RETURNING id, tx_ref, status, paid_at`,
      [order.id, provider, `${account_ref}:${order_number}:${Date.now()}`, order.total_amount]
    );

    await client.query(
      `UPDATE orders SET order_status = 'confirmed' WHERE id = $1`,
      [order.id]
    );

    await client.query('COMMIT');

    return res.json({
      ok: true,
      order_number,
      payment: paymentRes.rows[0],
    });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error(err);
    return res.status(500).json({ error: 'ክፍያ ማረጋገጫ አልተሳካም' });
  } finally {
    client.release();
  }
});


// 3) እቃው እንደደረሰ Escrow ገንዘቡን ለሻጩ መልቀቅ
app.post("/checkout/release-escrow", async (req, res) => {
  const client = await pool.connect();
  try {
    const { order_number } = req.body;
    if (!order_number) {
      return res.status(400).json({ error: "order_number ያስፈልጋል" });
    }

    await client.query("BEGIN");

    const orderRes = await client.query(
      "SELECT id FROM orders WHERE order_number = $1 FOR UPDATE",
      [order_number]
    );
    if (orderRes.rowCount === 0) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "ትዕዛዙ አልተገኘም" });
    }
    const orderId = orderRes.rows[0].id;

    const payRes = await client.query(
      `UPDATE payments
         SET status = 'RELEASED_TO_VENDOR'
         WHERE order_id = $1 AND status = 'HELD'
         RETURNING id, amount, tx_ref, status`,
      [orderId]
    );
    if (payRes.rowCount === 0) {
      await client.query("ROLLBACK");
      return res.status(400).json({ error: "ሊለቀቅ የሚችል (held) ክፍያ አልተገኘም" });
    }

    await client.query(
      `UPDATE orders SET order_status = 'delivered' WHERE id = $1`,
      [orderId]
    );

    
    await client.query(
      "UPDATE orders SET order_status = 'RELEASED' WHERE id = const payRes = await client.query(
      `UPDATE payments
         SET status = 'RELEASED_TO_VENDOR'
         WHERE order_id = $1 AND status = 'HELD'
         RETURNING id, amount, tx_ref, status`,
      [orderId]
    );
    if (payRes.rowCount === 0) {
      await client.query("ROLLBACK");
      return res.status(400).json({ error: "ሊለቀቅ የሚችል (held) ክፍያ አልተገኘም" });
    }

    await client.query(
      `UPDATE orders SET order_status = 'delivered' WHERE id = $1`,
      [orderId]
    );

    ",
      [orderId]
    );

    await client.query(
      "UPDATE orders SET order_status = 'delivered' WHERE id = const payRes = await client.query(
      `UPDATE payments
         SET status = 'RELEASED_TO_VENDOR'
         WHERE order_id = $1 AND status = 'HELD'
         RETURNING id, amount, tx_ref, status`,
      [orderId]
    );
    if (payRes.rowCount === 0) {
      await client.query("ROLLBACK");
      return res.status(400).json({ error: "ሊለቀቅ የሚችል (held) ክፍያ አልተገኘም" });
    }

    await client.query(
      `UPDATE orders SET order_status = 'delivered' WHERE id = $1`,
      [orderId]
    );

    
    await client.query(
      "UPDATE orders SET order_status = 'RELEASED' WHERE id = const payRes = await client.query(
      `UPDATE payments
         SET status = 'RELEASED_TO_VENDOR'
         WHERE order_id = $1 AND status = 'HELD'
         RETURNING id, amount, tx_ref, status`,
      [orderId]
    );
    if (payRes.rowCount === 0) {
      await client.query("ROLLBACK");
      return res.status(400).json({ error: "ሊለቀቅ የሚችል (held) ክፍያ አልተገኘም" });
    }

    await client.query(
      `UPDATE orders SET order_status = 'delivered' WHERE id = $1`,
      [orderId]
    );

    ",
      [orderId]
    );
",
      [orderId]
    );

    await client.query(
      "UPDATE orders SET order_status = 'RELEASED' WHERE id = const payRes = await client.query(
      `UPDATE payments
         SET status = 'RELEASED_TO_VENDOR'
         WHERE order_id = $1 AND status = 'HELD'
         RETURNING id, amount, tx_ref, status`,
      [orderId]
    );
    if (payRes.rowCount === 0) {
      await client.query("ROLLBACK");
      return res.status(400).json({ error: "ሊለቀቅ የሚችል (held) ክፍያ አልተገኘም" });
    }

    await client.query(
      `UPDATE orders SET order_status = 'delivered' WHERE id = $1`,
      [orderId]
    );

    
    await client.query(
      "UPDATE orders SET order_status = 'RELEASED' WHERE id = const payRes = await client.query(
      `UPDATE payments
         SET status = 'RELEASED_TO_VENDOR'
         WHERE order_id = $1 AND status = 'HELD'
         RETURNING id, amount, tx_ref, status`,
      [orderId]
    );
    if (payRes.rowCount === 0) {
      await client.query("ROLLBACK");
      return res.status(400).json({ error: "ሊለቀቅ የሚችል (held) ክፍያ አልተገኘም" });
    }

    await client.query(
      `UPDATE orders SET order_status = 'delivered' WHERE id = $1`,
      [orderId]
    );

    ",
      [orderId]
    );

    await client.query(
      "UPDATE orders SET order_status = 'delivered' WHERE id = const payRes = await client.query(
      `UPDATE payments
         SET status = 'RELEASED_TO_VENDOR'
         WHERE order_id = $1 AND status = 'HELD'
         RETURNING id, amount, tx_ref, status`,
      [orderId]
    );
    if (payRes.rowCount === 0) {
      await client.query("ROLLBACK");
      return res.status(400).json({ error: "ሊለቀቅ የሚችል (held) ክፍያ አልተገኘም" });
    }

    await client.query(
      `UPDATE orders SET order_status = 'delivered' WHERE id = $1`,
      [orderId]
    );

    
    await client.query(
      "UPDATE orders SET order_status = 'RELEASED' WHERE id = const payRes = await client.query(
      `UPDATE payments
         SET status = 'RELEASED_TO_VENDOR'
         WHERE order_id = $1 AND status = 'HELD'
         RETURNING id, amount, tx_ref, status`,
      [orderId]
    );
    if (payRes.rowCount === 0) {
      await client.query("ROLLBACK");
      return res.status(400).json({ error: "ሊለቀቅ የሚችል (held) ክፍያ አልተገኘም" });
    }

    await client.query(
      `UPDATE orders SET order_status = 'delivered' WHERE id = $1`,
      [orderId]
    );

    ",
      [orderId]
    );
",
      [orderId]
    );
",
      [orderId]
    );
await client.query("COMMIT");
    return res.json({ ok: true, order_number, payment: payRes.rows[0] });
  } catch (err) {
    await client.query("ROLLBACK");
    console.error(err);
    return res.status(500).json({ error: "Escrow መልቀቅ አልተሳካም" });
  } finally {
    client.release();
  }
});

// 4) ትዕዛዝ ቢሰረዝ ወይም ችግር ቢኖር Refund ማድረግ
app.post("/checkout/refund-escrow", async (req, res) => {
  const client = await pool.connect();
  try {
    const { order_number } = req.body;
    if (!order_number) {
      return res.status(400).json({ error: "order_number ያስፈልጋል" });
    }

    await client.query("BEGIN");

    const orderRes = await client.query(
      "SELECT id FROM orders WHERE order_number = $1 FOR UPDATE",
      [order_number]
    );
    if (orderRes.rowCount === 0) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "ትዕዛዙ አልተገኘም" });
    }
    const orderId = orderRes.rows[0].id;

    const payRes = await client.query(
      `UPDATE payments
       SET escrow_status = 'refunded'
       WHERE order_id = $1 AND escrow_status = 'held'
       RETURNING id, amount, escrow_status`,
      [orderId]
    );
    if (payRes.rowCount === 0) {
      await client.query("ROLLBACK");
      return res.status(400).json({ error: "Refund የሚደረግ (held) ክፍያ አልተገኘም" });
    }

    await client.query(
      `UPDATE orders SET order_status = 'cancelled' WHERE id = $1`,
      [orderId]
    );

    await client.query("COMMIT");
    return res.json({ ok: true, order_number, payment: payRes.rows[0] });
  } catch (err) {
    await client.query("ROLLBACK");
    console.error(err);
    return res.status(500).json({ error: "Refund ማድረግ አልተሳካም" });
  } finally {
    client.release();
  }
});

const port = process.env.PORT || 3000;

async function sendSmsOtp(phone, otp) {
  const provider = (process.env.SMS_PROVIDER || 'console').toLowerCase();
  const message = 'የክፍያ ማረጋገጫ OTP ኮድዎ: ' + otp + ' (ለ5 ደቂቃ ያገለግላል)።';

  if (provider !== 'afromessage' || !process.env.AFROMESSAGE_API_KEY) {
    console.log('[SMS:console -> ' + phone + '] OTP: ' + otp);
    return { provider: 'console' };
  }

  const body = { to: phone, message };
  const sender = (process.env.AFROMESSAGE_SENDER_ID || '').trim();
  if (sender) body.from = sender;

  const signal = typeof AbortSignal !== 'undefined' && AbortSignal.timeout
    ? AbortSignal.timeout(12000)
    : undefined;

  const res = await fetch('https://api.afromessage.com/api/send', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + process.env.AFROMESSAGE_API_KEY.trim(),
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
    signal,
  });

  const raw = await res.text();
  let data = {};
  try { data = JSON.parse(raw); } catch (_) {}
  console.log('[AfroMessage response]', res.status, raw);

  if (!res.ok || data.acknowledge === 'error') {
    throw new Error('AfroMessage error (' + res.status + '): ' + raw);
  }
  return { provider: 'afromessage', data };
}

app.listen(port, () => console.log(`Server running on port ${port}`));
