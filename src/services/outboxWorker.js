const outbox = require('./outbox');
const { processContactSync } = require('./contactSync');
const { processResendUnsubscribe } = require('./resendUnsubscribe');
const { processAdminNotifyBatch } = require('./adminNotify');

const SPACING_MS = 120; // Resend allows about 10 requests per second
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const settle = async (job, r) => {
  if (r.defer) return outbox.defer(job, r.defer, r.reason);
  if (r.error) {
    const status = await outbox.fail(job, r.error);
    console.error(`Outbox ${job.kind} #${job.id} ${status}: ${r.error.message}`);
    return null;
  }
  return outbox.complete(job.id, r.result || { outcome: r.outcome });
};

const runOnce = async (limit = 10) => {
  const jobs = await outbox.claimDue(limit);
  const notify = jobs.filter((j) => j.kind === 'admin_notify');
  const rest = jobs.filter((j) => j.kind !== 'admin_notify');

  for (const job of rest) {
    try {
      let r;
      if (job.kind === 'contact_sync') r = await processContactSync(job);
      else if (job.kind === 'resend_unsubscribe') r = await processResendUnsubscribe(job);
      else r = { error: Object.assign(new Error(`unknown job kind ${job.kind}`), { retryable: false }) };
      await settle(job, r);
    } catch (err) {
      await settle(job, { error: err });
    }
    await sleep(SPACING_MS);
  }

  if (notify.length) {
    try {
      for (const r of await processAdminNotifyBatch(notify)) await settle(r.job, r);
    } catch (err) {
      for (const job of notify) await settle(job, { error: err });
    }
  }
  return jobs.length;
};

let timer = null;
let running = false;
const startWorker = () => {
  if (process.env.OUTBOX_WORKER === 'off' || timer) return;
  timer = setInterval(async () => {
    if (running) return;
    running = true;
    try { await runOnce(); } catch (err) { console.error('Outbox worker error:', err.message); } finally { running = false; }
  }, Number(process.env.OUTBOX_INTERVAL_MS) || 15000);
  timer.unref();
};
const stopWorker = () => { if (timer) clearInterval(timer); timer = null; };

module.exports = { runOnce, startWorker, stopWorker };
