const express = require('express');
const { Pool } = require('pg');
const path = require('node:path');
const fs = require('node:fs');
const { purchase, reconcile, plans, RequestError } = require('./wallet');
const schema = fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8');

function createApp(pool, log = console.log) {
  const app = express();
  const wallet = 'demo';
  app.disable('x-powered-by');
  app.use(express.static(path.join(__dirname, 'public')));
  app.use(express.json({ limit: '2kb' }));
  app.use((req, res, next) => {
    if (req.method === 'POST' && !req.is('application/json')) return res.sendStatus(415);
    next();
  });
  function report(event, result) {
    log(JSON.stringify({ at: new Date().toISOString(), event, id: result.id, status: result.status }));
  }
  app.get('/wallet', async (req, res) => {
    const { rows: [state] } = await pool.query(
      `SELECT balance, (SELECT json_agg(p) FROM (
         SELECT id,plan,amount,status,created_at,resolved_at FROM purchases
         WHERE wallet=$1 ORDER BY created_at DESC LIMIT 30
       ) p) AS purchases FROM wallets WHERE id=$1`, [wallet]);
    res.json({ ...state, plans });
  });
  app.post('/purchases', async (req, res) => {
    const result = await purchase(pool, wallet, req.get('Idempotency-Key'), req.body || {});
    report(result.replay ? 'replay' : 'debit', result);
    res.status(result.replay ? 200 : 201).json(result);
  });
  app.param('id', (req, res, next, id) => {
    if (!/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id)) return res.sendStatus(400);
    next();
  });
  app.post('/purchases/:id/reconcile', async (req, res) => {
    const result = await reconcile(pool, wallet, req.params.id);
    report('lookup', result);
    res.json(result);
  });
  // Local simulator only. The first definitive response is immutable.
  app.post('/simulator/:id', async (req, res) => {
    const outcome = req.body?.outcome;
    if (!['success','failure'].includes(outcome)) throw new RequestError(400, 'Invalid result');
    const saved = await pool.query(
      `INSERT INTO provider_results SELECT id,$1 FROM purchases WHERE id=$2 AND wallet=$3
       ON CONFLICT DO NOTHING`, [outcome, req.params.id, wallet]);
    if (!saved.rowCount) throw new RequestError(409, 'Unknown or already resolved reference');
    res.sendStatus(204);
  });
  app.use((err, req, res, next) => {
    if (err instanceof RequestError) return res.status(err.status).json({ error: err.message });
    if (err.status === 400 || err.status === 413) return res.status(err.status).json({ error: 'Invalid body' });
    report('internal-error', { status: 500 });
    res.status(500).json({ error: 'Unable to process request' });
  });
  return app;
}

if (require.main === module) {
  if (!process.env.DATABASE_URL) throw new Error('Set DATABASE_URL to a dedicated demo database');
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  pool.query(schema).then(() => {
    createApp(pool).listen(3400, '127.0.0.1', () => console.log('Open http://127.0.0.1:3400'));
  }).catch(error => { console.error('Database setup failed', error.code); process.exitCode = 1; pool.end(); });
}
module.exports = { createApp, schema };
