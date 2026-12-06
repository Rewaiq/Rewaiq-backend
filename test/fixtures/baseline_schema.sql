-- TEST FIXTURE ONLY. Reconstructed from columns referenced in the repo (createTables.js, migrate2-5.js and
-- controller queries). NOT a production schema and NOT a migration. Used to run tests on a disposable database.
CREATE TABLE users (
  id SERIAL PRIMARY KEY,
  full_name VARCHAR(100) NOT NULL,
  email VARCHAR(100) UNIQUE NOT NULL,
  password VARCHAR(255) NOT NULL,
  phone VARCHAR(20),
  role VARCHAR(20) DEFAULT 'user',
  coin_balance INTEGER DEFAULT 0,
  is_verified BOOLEAN DEFAULT FALSE,
  is_email_verified BOOLEAN DEFAULT FALSE,
  profile_picture VARCHAR(500), bio TEXT, interests TEXT[],
  referral_code VARCHAR(20) UNIQUE, referred_by INTEGER REFERENCES users(id),
  google_id VARCHAR(100), reset_token VARCHAR(100), reset_token_expires TIMESTAMP,
  created_at TIMESTAMP DEFAULT NOW()
);
-- Minimal stubs so the real app boots and wallet regression checks can run (column lists are guesses).
CREATE TABLE transactions (id SERIAL PRIMARY KEY, user_id INTEGER REFERENCES users(id), type VARCHAR(30), amount NUMERIC, status VARCHAR(20), created_at TIMESTAMP DEFAULT NOW());
CREATE TABLE blocked_ips (id SERIAL PRIMARY KEY, ip_address VARCHAR(64), expires_at TIMESTAMP, blocked_at TIMESTAMP DEFAULT NOW());
CREATE TABLE activity_logs (id SERIAL PRIMARY KEY, user_id INTEGER, action TEXT, details JSONB, ip_address VARCHAR(64), created_at TIMESTAMP DEFAULT NOW());
CREATE TABLE notifications (id SERIAL PRIMARY KEY, user_id INTEGER REFERENCES users(id), title TEXT, message TEXT, type VARCHAR(20), is_read BOOLEAN DEFAULT FALSE, created_at TIMESTAMP DEFAULT NOW());
CREATE TABLE stream_sessions (id SERIAL PRIMARY KEY, user_id INTEGER REFERENCES users(id), status VARCHAR(20), created_at TIMESTAMP DEFAULT NOW());
CREATE TABLE platform_stats (date DATE PRIMARY KEY, total_users INT, total_streams INT, total_coins_earned NUMERIC);
