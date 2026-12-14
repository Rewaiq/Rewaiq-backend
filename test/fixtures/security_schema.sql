-- TEST FIXTURE ONLY (disposable local database). Reconstructed from the columns the existing code reads and writes
-- (createTables.js, migrate2-5.js and controller queries). It is NOT a production schema and NOT a migration.
DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;
CREATE TABLE users (
  id SERIAL PRIMARY KEY, full_name VARCHAR(100) NOT NULL, email VARCHAR(100) UNIQUE NOT NULL, password VARCHAR(255) NOT NULL,
  phone VARCHAR(20), role VARCHAR(20) DEFAULT 'user', coin_balance INTEGER DEFAULT 0, is_verified BOOLEAN DEFAULT FALSE,
  is_email_verified BOOLEAN DEFAULT FALSE, profile_picture VARCHAR(500), bio TEXT, interests TEXT[],
  referral_code VARCHAR(20) UNIQUE, referred_by INTEGER REFERENCES users(id), google_id VARCHAR(100),
  reset_token VARCHAR(100), reset_token_expires TIMESTAMP, created_at TIMESTAMP DEFAULT NOW());
CREATE TABLE tasks (id SERIAL PRIMARY KEY, title VARCHAR(200) NOT NULL, description TEXT, reward_coins INTEGER NOT NULL DEFAULT 0,
  task_type VARCHAR(50), target_url TEXT, is_active BOOLEAN DEFAULT TRUE, created_at TIMESTAMP DEFAULT NOW());
CREATE TABLE task_completions (id SERIAL PRIMARY KEY, user_id INTEGER REFERENCES users(id), task_id INTEGER REFERENCES tasks(id),
  proof_url TEXT, status VARCHAR(20) DEFAULT 'pending', completed_at TIMESTAMP DEFAULT NOW());
CREATE TABLE transactions (id SERIAL PRIMARY KEY, user_id INTEGER REFERENCES users(id), type VARCHAR(30), amount NUMERIC,
  status VARCHAR(20), metadata JSONB, created_at TIMESTAMP DEFAULT NOW());
CREATE TABLE notifications (id SERIAL PRIMARY KEY, user_id INTEGER REFERENCES users(id), title TEXT, message TEXT,
  type VARCHAR(20), is_read BOOLEAN DEFAULT FALSE, created_at TIMESTAMP DEFAULT NOW());
CREATE TABLE tracks (id SERIAL PRIMARY KEY, artist_id INTEGER REFERENCES users(id), title VARCHAR(200) NOT NULL, description TEXT,
  genre VARCHAR(100), content_type VARCHAR(20) NOT NULL, original_url VARCHAR(500) NOT NULL, embed_url VARCHAR(500) NOT NULL,
  cover_image VARCHAR(500), campaign_coins INTEGER DEFAULT 10, target_streams INTEGER DEFAULT 1000, total_streams INTEGER DEFAULT 0,
  is_active BOOLEAN DEFAULT TRUE, created_at TIMESTAMP DEFAULT NOW());
CREATE TABLE campaign_requests (id SERIAL PRIMARY KEY, brand_name TEXT, task_title TEXT, task_description TEXT, target_url TEXT,
  contact_email TEXT, contact_phone TEXT, package_id TEXT, package_name TEXT, price NUMERIC, coins_per_completion INTEGER,
  reach TEXT, paystack_reference TEXT, status VARCHAR(20) DEFAULT 'pending', rejection_reason TEXT, approved_at TIMESTAMP,
  created_at TIMESTAMP DEFAULT NOW());
CREATE TABLE blocked_ips (id SERIAL PRIMARY KEY, ip_address VARCHAR(64), expires_at TIMESTAMP, blocked_at TIMESTAMP DEFAULT NOW());
CREATE TABLE activity_logs (id SERIAL PRIMARY KEY, user_id INTEGER, action TEXT, details JSONB, ip_address VARCHAR(64), created_at TIMESTAMP DEFAULT NOW());
CREATE TABLE stream_sessions (id SERIAL PRIMARY KEY, user_id INTEGER REFERENCES users(id), status VARCHAR(20), created_at TIMESTAMP DEFAULT NOW());
CREATE TABLE platform_stats (date DATE PRIMARY KEY, total_users INT, total_streams INT, total_coins_earned NUMERIC);
CREATE TABLE referrals (id SERIAL PRIMARY KEY, referrer_id INTEGER REFERENCES users(id), referred_id INTEGER REFERENCES users(id), coins_awarded INTEGER DEFAULT 0, status VARCHAR(20) DEFAULT 'pending', created_at TIMESTAMP DEFAULT NOW());
-- Columns and tables used by the authentication flow (maintenance mode tests).
ALTER TABLE users ADD COLUMN registration_ip VARCHAR(64), ADD COLUMN last_login_ip VARCHAR(64),
  ADD COLUMN updated_at TIMESTAMP, ADD COLUMN referral_count INTEGER DEFAULT 0;
CREATE TABLE login_attempts (id SERIAL PRIMARY KEY, email TEXT, ip_address VARCHAR(64), success BOOLEAN, created_at TIMESTAMP DEFAULT NOW());
CREATE TABLE otp_codes (id SERIAL PRIMARY KEY, email TEXT, otp VARCHAR(10), expires_at TIMESTAMP, used BOOLEAN DEFAULT FALSE, created_at TIMESTAMP DEFAULT NOW());
