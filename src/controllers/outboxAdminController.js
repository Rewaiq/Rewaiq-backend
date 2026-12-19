const outbox = require('../services/outbox');

const getOutbox = async (req, res) => {
  try {
    return res.json(await outbox.stats());
  } catch (err) {
    console.error('getOutbox error:', err.message);
    return res.status(500).json({ message: 'Could not load outbox' });
  }
};

const retryOutbox = async (req, res) => {
  try {
    const raw = req.body && req.body.id;
    const id = raw === undefined || raw === null ? null : Number(raw);
    if (id !== null && !Number.isInteger(id)) return res.status(400).json({ message: 'id must be an integer' });
    return res.json({ requeued: await outbox.retryDead(id) });
  } catch (err) {
    console.error('retryOutbox error:', err.message);
    return res.status(500).json({ message: 'Could not retry jobs' });
  }
};

module.exports = { getOutbox, retryOutbox };
