async function sendSms(phone, message) {
  const provider = (process.env.SMS_PROVIDER || 'console').toLowerCase();

  if (provider === 'console') {
    console.log(`[SMS:console -> ${phone}] ${message}`);
    return { ok: true, provider: 'console' };
  }

  if (provider === 'afromessage') {
    const apiKey = process.env.AFROMESSAGE_API_KEY;
    const sender = process.env.AFROMESSAGE_SENDER_ID;
    if (!apiKey) {
      throw new Error('AFROMESSAGE_API_KEY በ .env ውስጥ አልተሞላም');
    }

    const res = await fetch('https://api.afromessage.com/api/send', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        to: phone,
        message,
        ...(sender ? { sender } : {}),
      }),
    });

    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(`AfroMessage ስህተት (${res.status}): ${JSON.stringify(data)}`);
    }
    return { ok: true, provider: 'afromessage', data };
  }

  if (provider === 'webhook') {
    const url = process.env.SMS_WEBHOOK_URL;
    if (!url) {
      throw new Error('SMS_WEBHOOK_URL በ .env ውስጥ አልተሞላም');
    }

    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(process.env.SMS_WEBHOOK_TOKEN
          ? { Authorization: `Bearer ${process.env.SMS_WEBHOOK_TOKEN}` }
          : {}),
      },
      body: JSON.stringify({ phone, message }),
    });

    if (!res.ok) {
      throw new Error(`SMS webhook ስህተት (${res.status})`);
    }
    return { ok: true, provider: 'webhook' };
  }

  throw new Error(`ያልታወቀ SMS_PROVIDER: ${provider}`);
}

module.exports = { sendSms };
