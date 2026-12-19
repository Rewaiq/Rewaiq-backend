// Thin client for the Resend REST API. Only endpoints documented at resend.com/docs are used:
//   POST /emails, POST /contacts, PATCH /contacts/{id or email},
//   POST /contacts/{id or email}/segments/{segmentId}
// RESEND_API_BASE exists so tests can point at a local fake server.
require('dotenv').config();

const apiBase = () => (process.env.RESEND_API_BASE || 'https://api.resend.com').replace(/\/+$/, '');

class ResendError extends Error {
  constructor(message, { status = 0, code = '', retryAfterMs = null, network = false } = {}) {
    super(message);
    this.name = 'ResendError';
    this.status = status;
    this.code = code;
    this.retryAfterMs = retryAfterMs;
    this.network = network;
  }
  get quota() {
    if (this.code === 'daily_quota_exceeded') return 'daily';
    if (this.code === 'monthly_quota_exceeded') return 'monthly';
    return null;
  }
  // Worth trying again later. Everything else needs a person to fix something first.
  get retryable() {
    return this.network || this.status === 429 || this.status === 408 || this.status >= 500;
  }
}

const request = async (method, path, body) => {
  if (!process.env.RESEND_API_KEY) {
    throw new ResendError('RESEND_API_KEY is not set', { code: 'not_configured' });
  }
  let res;
  try {
    res = await fetch(`${apiBase()}${path}`, {
      method,
      headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(10000)
    });
  } catch (err) {
    throw new ResendError(`Resend ${method} ${path} unreachable: ${err.message}`, { network: true });
  }

  let data = null;
  try { data = await res.json(); } catch { /* empty or non JSON body */ }
  if (res.ok) return data;

  const retryAfter = Number(res.headers.get('retry-after'));
  throw new ResendError(
    `Resend ${method} ${path} failed (${res.status} ${data?.name || ''}): ${data?.message || 'no message'}`,
    {
      status: res.status,
      code: data?.name || '',
      retryAfterMs: Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : null
    }
  );
};

const enc = encodeURIComponent;

module.exports = {
  ResendError,
  request,
  sendEmail: (payload) => request('POST', '/emails', payload),
  createContact: (body) => request('POST', '/contacts', body),
  updateContact: (email, body) => request('PATCH', `/contacts/${enc(email)}`, body),
  addContactToSegment: (email, segmentId) => request('POST', `/contacts/${enc(email)}/segments/${enc(segmentId)}`)
};
