const DEFAULT_BASE_URL = 'https://api.afromessage.com/api/send';

function normalizePhone(phone) {
  return String(phone || '').replace(/[^\d+]/g, '').trim();
}

async function postJson(url, headers, body) {
  const res = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let data = {};
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { raw: text };
  }
  return { ok: res.ok, status: res.status, data };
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
    const baseUrl = (process.env.AFROMESSAGE_API_URL || DEFAULT_BASE_URL).trim();

    if (!apiKey) {
      throw new Error('AFROMESSAGE_API_KEY በ .env / Render Environment ውስጥ አልተሞላም');
    }

    const payload = {
      to,
      message,
      ...(sender ? { sender } : {}),
      ...(identifierId ? { identifier_id: identifierId } : {}),
      ...(callback ? { callback } : {}),
    };

    // 1) Standard Bearer token attempt
    let attempt = await postJson(
      baseUrl,
      {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      payload
    );

    // 2) Fallback: if 401, retry with raw token or query param style used by some AfroMessage setups
    if (!attempt.ok && attempt.status === 401) {
      const altHeader = await postJson(
        baseUrl,
        {
          'Content-Type': 'application/json',
          Authorization: apiKey,
        },
        payload
      );
      if (altHeader.ok) {
        attempt = altHeader;
      } else {
        const queryUrl = new URL(baseUrl);
        queryUrl.searchParams.set('to', to);
        queryUrl.searchParams.set('message', message);
        if (sender) queryUrl.searchParams.set('from', sender);
        if (identifierId) queryUrl.searchParams.set('identifier_id', identifierId);

        const getRes = await fetch(queryUrl.toString(), {
          method: 'GET',
          headers: {
            Authorization: `Bearer ${apiKey}`,
          },
        });
        const getText = await getRes.text();
        let getData = {};
        try {
          getData = getText ? JSON.parse(getText) : {};
        } catch {
          getData = { raw: getText };
        }
        if (getRes.ok) {
          attempt = { ok: true, status: getRes.status, data: getData };
        }
      }
    }

    if (!attempt.ok) {
      const detail =
        attempt.data && Object.keys(attempt.data).length > 0
          ? JSON.stringify(attempt.data)
          : 'Unauthorized / Invalid API key or sender';
      throw new Error(`AfroMessage ስህተት (${attempt.status}): ${detail}`);
    }

    return { ok: true, provider: 'afromessage', data: attempt.data };
  }

  throw new Error(`ያልታወቀ SMS_PROVIDER: ${provider}`);
}

module.exports = { sendSms };
