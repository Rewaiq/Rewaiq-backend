const pool = require('../config/db');
const { setMarketingConsent } = require('../services/consent');

const getMarketing = async (req, res) => {
  try {
    const r = await pool.query('SELECT marketing_opt_in FROM users WHERE id = $1', [req.user.id]);
    if (!r.rows.length) return res.status(404).json({ message: 'User not found' });
    return res.json({ marketing_opt_in: r.rows[0].marketing_opt_in === true });
  } catch (err) {
    console.error('getMarketing error:', err.message);
    return res.status(500).json({ message: 'Could not load preference' });
  }
};

const updateMarketing = async (req, res) => {
  const optIn = req.body && req.body.opt_in;
  if (typeof optIn !== 'boolean') {
    return res.status(400).json({ message: 'opt_in must be true or false' });
  }
  try {
    await setMarketingConsent(req.user.id, optIn, 'profile');
    return res.json({ marketing_opt_in: optIn });
  } catch (err) {
    console.error('updateMarketing error:', err.message);
    return res.status(500).json({ message: 'Could not save preference' });
  }
};

module.exports = { getMarketing, updateMarketing };
