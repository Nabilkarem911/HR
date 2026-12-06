const express = require('express');
const { query, queryOne, queryAll } = require('../config/db');
const { rbacMiddleware } = require('../middleware/rbac');

const router = express.Router();

// Keys whose values must never be exposed through the API (tokens, secrets, passwords)
const SENSITIVE_KEY_PATTERN = /(token|secret|password|api_key|private_key)/i;

function maskSettingValue(key, value) {
  if (value === null || value === undefined) return value;
  if (SENSITIVE_KEY_PATTERN.test(key)) {
    return typeof value === 'string' && value.length > 4
      ? `${value.slice(0, 4)}••••••••`
      : '••••••••';
  }
  return value;
}

// ── GET /api/settings ──
router.get('/', rbacMiddleware('users', 'view'), async (req, res, next) => {
  try {
    const rows = await queryAll(`SELECT * FROM system_settings ORDER BY setting_key ASC`);
    const result = {};
    rows.forEach(r => { result[r.setting_key] = maskSettingValue(r.setting_key, r.setting_value); });
    res.json({ data: result });
  } catch (err) { next(err); }
});

// ── GET /api/settings/:key ──
router.get('/:key', rbacMiddleware('users', 'view'), async (req, res, next) => {
  try {
    const row = await queryOne(`SELECT * FROM system_settings WHERE setting_key = $1`, [req.params.key]);
    if (!row) return res.status(404).json({ error: 'Setting not found' });
    res.json({ data: { ...row, setting_value: maskSettingValue(row.setting_key, row.setting_value) } });
  } catch (err) { next(err); }
});

// ── PUT /api/settings/:key (upsert) ──
router.put('/:key', async (req, res, next) => {
  try {
    if (req.user.role !== 'super_admin') {
      return res.status(403).json({ error: 'Forbidden' });
    }
    const { setting_value } = req.body;
    const row = await queryOne(
      `INSERT INTO system_settings (setting_key, setting_value) VALUES ($1, $2)
       ON CONFLICT (setting_key) DO UPDATE SET setting_value = $2
       RETURNING *`,
      [req.params.key, setting_value]
    );
    res.json({ data: row });
  } catch (err) { next(err); }
});

// ── POST /api/settings ──
router.post('/', async (req, res, next) => {
  try {
    if (req.user.role !== 'super_admin') {
      return res.status(403).json({ error: 'Forbidden' });
    }
    const { setting_key, setting_value } = req.body;
    const row = await queryOne(
      `INSERT INTO system_settings (setting_key, setting_value) VALUES ($1, $2)
       ON CONFLICT (setting_key) DO UPDATE SET setting_value = $2
       RETURNING *`,
      [setting_key, setting_value]
    );
    res.status(201).json({ data: row });
  } catch (err) { next(err); }
});

module.exports = router;
