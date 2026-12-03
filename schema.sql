-- Mohammadia Enterprise Portal — D1 Schema
-- Run: wrangler d1 execute mohammadia-portal-db --file=schema.sql --remote

PRAGMA journal_mode = WAL;

CREATE TABLE IF NOT EXISTS organizations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  code TEXT UNIQUE NOT NULL,
  logo_key TEXT,
  theme_color TEXT DEFAULT '#0f766e',
  is_main INTEGER DEFAULT 0,
  created_at TEXT DEFAULT (datetime('now')),
  updated_at TEXT DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  org_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  emp_code TEXT NOT NULL,
  name TEXT NOT NULL,
  pin TEXT NOT NULL DEFAULT '0000',
  role TEXT NOT NULL DEFAULT 'employee',      -- super_admin | manager | employee
  phone TEXT,
  designation TEXT,
  photo_key TEXT,
  basic_salary REAL DEFAULT 0,
  late_deduction_per_min REAL DEFAULT 1,         -- taka per late minute
  joining_date TEXT,
  status TEXT DEFAULT 'active',
  created_at TEXT DEFAULT (datetime('now')),
  UNIQUE(org_id, emp_code)
);

CREATE TABLE IF NOT EXISTS attendance (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  org_id INTEGER NOT NULL,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  work_date TEXT NOT NULL,                      -- YYYY-MM-DD
  check_in_at TEXT, check_in_lat REAL, check_in_lng REAL, check_in_photo TEXT, check_in_note TEXT,
  lunch_out_at TEXT, lunch_in_at TEXT,
  check_out_at TEXT, check_out_lat REAL, check_out_lng REAL, check_out_photo TEXT, check_out_note TEXT,
  status TEXT DEFAULT 'present',                -- present | late | field | leave | absent
  created_at TEXT DEFAULT (datetime('now')),
  UNIQUE(user_id, work_date)
);

CREATE TABLE IF NOT EXISTS location_pings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  org_id INTEGER NOT NULL,
  user_id INTEGER NOT NULL,
  lat REAL NOT NULL, lng REAL NOT NULL,
  created_at TEXT DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_pings_recent ON location_pings(org_id, created_at);

CREATE TABLE IF NOT EXISTS leaves (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  org_id INTEGER NOT NULL,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  from_date TEXT NOT NULL, to_date TEXT NOT NULL,
  reason TEXT, status TEXT DEFAULT 'pending',   -- pending | approved | rejected
  created_at TEXT DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS sales (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  org_id INTEGER NOT NULL,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  sale_date TEXT NOT NULL,
  amount REAL NOT NULL,
  commission REAL NOT NULL DEFAULT 0,
  note TEXT,
  created_by INTEGER,
  created_at TEXT DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS payroll_slips (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  org_id INTEGER NOT NULL,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  year INTEGER NOT NULL, month INTEGER NOT NULL,  -- month 1-12
  basic REAL DEFAULT 0,
  commission REAL DEFAULT 0,
  late_deduction REAL DEFAULT 0,
  other_deduction REAL DEFAULT 0,
  net_payable REAL DEFAULT 0,
  paid_amount REAL DEFAULT 0,
  status TEXT DEFAULT 'due',                      -- due | paid | partial
  generated_at TEXT DEFAULT (datetime('now')),
  UNIQUE(user_id, year, month)
);

CREATE TABLE IF NOT EXISTS notices (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  org_id INTEGER NOT NULL,
  title TEXT NOT NULL, body TEXT,
  created_at TEXT DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT
);

CREATE TABLE IF NOT EXISTS cleanup_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  deleted_count INTEGER, created_at TEXT DEFAULT (datetime('now'))
);

-- ---- Seed data ----
INSERT OR IGNORE INTO organizations (id, name, code, theme_color, is_main) VALUES
  (1, 'Mohammadia Digital', 'MD', '#0f766e', 1),
  (2, 'Mohammadia Telecom', 'MT', '#1d4ed8', 0);

INSERT OR IGNORE INTO users (id, org_id, emp_code, name, pin, role, designation, basic_salary, phone) VALUES
  (1, 1, 'ADMIN-01', 'Super Admin', '1234', 'super_admin', 'Master Administrator', 0, ''),
  (2, 1, 'MD-M01', 'Manager (Digital)', '1234', 'manager', 'Manager', 30000, ''),
  (3, 2, 'MT-M01', 'Manager (Telecom)', '1234', 'manager', 'Manager', 28000, ''),
  (4, 1, 'MD-E01', 'Rahim Uddin', '1234', 'employee', 'Sales Representative', 15000, ''),
  (5, 2, 'MT-E01', 'Karim Hossain', '1234', 'employee', 'Sales Representative', 14000, '');

INSERT OR IGNORE INTO settings (key, value) VALUES
  ('app_name', 'Mohammadia Enterprise Portal'),
  ('app_logo_key', ''),
  ('theme_color', '#0f766e'),
  ('late_threshold_min', '10'),
  ('office_lat', '23.8103'),
  ('office_lng', '90.4125'),
  ('geofence_radius_m', '500'),
  ('cleanup_days', '60');
