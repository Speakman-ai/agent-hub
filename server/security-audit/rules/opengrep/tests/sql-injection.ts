import Database from 'better-sqlite3';
import express from 'express';

const db = new Database(':memory:');
const app = express();

app.get('/users', (req, res) => {
  const name = req.query.name as string;
  // ruleid: js-sql-string-built
  const a = db.prepare(`SELECT * FROM users WHERE name = '${name}'`).get();
  // ruleid: js-sql-string-built
  db.exec('DELETE FROM users WHERE id = ' + req.params.id);
  const sql = `SELECT * FROM users WHERE name = '${req.body.name}'`;
  // ruleid: js-sql-string-built
  const b = db.prepare(sql).all();
  // ok: js-sql-string-built
  const c = db.prepare('SELECT * FROM users WHERE name = ?').get(name);
  // ok: js-sql-string-built
  const d = db.prepare(`SELECT * FROM users WHERE id = ${Number(req.params.id)}`).get();
  // ruleid: js-sql-string-built
  const e = db.prepare(req.body.sql).all();
  const trustedColumn = 'created_at';
  // ok: js-sql-string-built
  const f = db
    .prepare(`SELECT * FROM users ORDER BY ${trustedColumn} LIMIT ?`)
    .all(req.query.limit);
  const pool = { query: (sql: string, params: unknown[]) => ({ sql, params }) };
  // ok: js-sql-string-built
  const g = pool.query(`SELECT * FROM users ORDER BY ${trustedColumn} LIMIT ?`, [req.query.limit]);
  // ok: js-sql-string-built
  const h = pool.query('SELECT * FROM users WHERE name = $1', [req.body.name]);
  const THREAD_RE = /^spaces\/([^/]+)/;
  // ok: js-sql-string-built
  const i = THREAD_RE.exec(String(req.query.thread));
  // ok: js-sql-string-built
  const j = /^Bearer\s+(.+)$/i.exec(String(req.headers.authorization));
  // The statement runs before the conversion: Number() does not make it safe.
  // ruleid: js-sql-string-built
  const k = Number(db.exec(req.body.sql));
  // ruleid: js-sql-string-built
  const l = parseInt(String(db.prepare(`SELECT ${req.query.col} FROM t`).get()), 10);
  res.json({ a, b, c, d, e, f, g, h, i, j, k, l });
});

export function migrate(table: string) {
  // ok: js-sql-string-built
  db.exec(`DROP TABLE IF EXISTS ${table}`);
}
