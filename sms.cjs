function normalizePhone(phone) {
  return String(phone || '').replace(/[^\d+]/g, '').trim();
}

async function parseResponse(res) {
  const text = await res.text();
  try {
    return text ? JSON.parse(text) : {};
  } catch {
    return { raw: text };
  }
}

async function sendSms(phone, message) {
  const provider = (process.env.SMS_PROVIDER || 'console').toLowerCase().trim();
  const to = normalizePhone(phone);

  if (provider === 'console') {
    console.log(`[SMS:console -> ${to}] ${message}`);
    return { ok: true, provider: 'console' };
  }

  if (provider === 'afromessage') {
    const apiKey = (process.env.AFROMESSAGE_API_KEY || '').trim();
    const sender = (process.env.AFROMESSAGE_SENDER_ID || '').trim();
    const identifierId = (process.env.AFROMESSAGE_IDENTIFIER_ID || '').trim();
    const callback = (process.env.AFROMESSAGE_CALLBACK || '').trim();
    const sendUrl = (process.env.AFROMESSAGE_SEND_URL || 'https://api.afromessage.com/api/send').trim();
    const authMode = (process.env.AFROMESSAGE_AUTH_MODE || 'bearer').toLowerCase().trim();

    if (!apiKey) {
      throw new Error('AFROMESSAGE_API_KEY በ .env / Render Environment ውስጥ አልተሞላም');
    }

    const body = {
      to,
      message,
      ...(sender ? { sender, from: sender } : {}),
      ...(identifierId ? { identifier_id: identifierId } : {}),
      ...(callback ? { callback } : {}),
    };

    const headerVariants =
      authMode === 'raw'
        ? [{ 'Content-Type': 'application/json', Authorization: apiKey }]
        : authMode === 'token'
          ? [{ 'Content-Type': 'application/json', 'x-api-key': apiKey, token: apiKey }]
          : [
              { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
              { 'Content-Type': 'application/json', Authorization: apiKey },
            ];

    let lastStatus = 0;
    let lastData = {};

    for (const headers of headerVariants) {
      const res = await fetch(sendUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
      });
      const data = await parseResponse(res);
      if (res.ok) {
        return { ok: true, provider: 'afromessage', data };
      }
      lastStatus = res.status;
      lastData = data;
      if (res.status !== 401 && res.status !== 403) {
        break;
      }
    }

    throw new Error(`AfroMessage ስህተት (${lastStatus}): ${JSON.stringify(lastData)}`);
  }

  throw new Error(`ያልታወቀ SMS_PROVIDER: ${provider}`);
}

module.exports = { sendSms };
