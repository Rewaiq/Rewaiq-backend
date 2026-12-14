// Maintenance mode. Set MAINTENANCE_MODE=true to turn it on; anything else is off.
//
// While on, every request is refused with 503 unless it is on the short public
// list below or carries a valid JWT belonging to an administrator. The default
// is to refuse, so routers added later are covered without extra work.
const { verifyRequestToken } = require('./auth');
const { isAdmin } = require('./requireAdmin');

const isMaintenanceEnabled = () =>
  String(process.env.MAINTENANCE_MODE || '').trim().toLowerCase() === 'true';

const MAINTENANCE_BODY = Object.freeze({
  status: 'maintenance',
  code: 'MAINTENANCE_MODE',
  message: 'Rewaiq is undergoing scheduled maintenance. Please check back shortly.'
});

const sendMaintenance = (res) => {
  res.set('Retry-After', '3600');
  res.set('Cache-Control', 'no-store');
  return res.status(503).json(MAINTENANCE_BODY);
};

// Reachable without an admin token. Keep this list short.
// The Paystack webhook is not listed because it is mounted before this gate
// (see app.js); it is authenticated by Paystack's signature.
const PUBLIC_DURING_MAINTENANCE = new Set([
  'GET /',                         // health check
  'HEAD /',
  'POST /api/auth/login',          // controller refuses non administrators
  'GET /api/auth/google',          // passport refuses non administrators
  'GET /api/auth/google/callback',
  'GET /api/email/unsubscribe'     // opting out of email must always work
]);

// Express matches paths case insensitively and ignores a trailing slash.
const routeKey = (req) => `${req.method} ${req.path.toLowerCase().replace(/\/+$/, '') || '/'}`;

const maintenanceGate = async (req, res, next) => {
  if (!isMaintenanceEnabled()) return next();
  if (PUBLIC_DURING_MAINTENANCE.has(routeKey(req))) return next();

  try {
    // Only the bearer token counts here, never a passport session cookie.
    const decoded = verifyRequestToken(req);
    if (decoded?.id && await isAdmin(decoded.id)) {
      req.user = decoded;
      return next();
    }
  } catch (err) {
    console.error('Maintenance admin check failed:', err.message); // fail closed
  }

  return sendMaintenance(res);
};

// Public, database free endpoint the frontend uses to decide what to show.
const maintenanceStatus = (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({ maintenance: isMaintenanceEnabled() });
};

module.exports = { isMaintenanceEnabled, maintenanceGate, maintenanceStatus, sendMaintenance };
