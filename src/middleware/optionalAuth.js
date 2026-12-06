const jwt = require('jsonwebtoken');

// Same token format as middleware/auth.js, but never rejects. A missing, malformed or expired token
// simply means the visitor is anonymous. Used only for public browsing of opportunities.
const optionalAuth = (req, res, next) => {
  const token = req.headers.authorization?.split(' ')[1];
  if (token) {
    try {
      const decoded = jwt.verify(token, process.env.JWT_SECRET);
      if (decoded && Number.isInteger(decoded.id)) req.user = decoded;
    } catch (err) {
      // treat as anonymous
    }
  }
  next();
};

module.exports = optionalAuth;
