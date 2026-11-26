'use strict';

// Real PostgreSQL (PGlite, in-process WASM) with the PRODUCTION migration
// applied — so SQL in services is verified against a real planner/constraints,
// not a string-matching mock. Test-only (devDependency).

const { PGlite } = require('@electric-sql/pglite');

async function createRealDb() {
  const { pgcrypto } = require('@electric-sql/pglite/contrib/pgcrypto');
  const pg = new PGlite({ extensions: { pgcrypto } });
  const { statements } = require('../../src/db/migrations/init.js');
  for (const statement of statements) {
    await pg.query(statement);
  }
  const database = {
    isConfigured: () => true,
    query: (text, params) => pg.query(text, params),
    transaction: async (fn) => pg.transaction(async (tx) => fn({ query: (t, p) => tx.query(t, p) })),
    close: () => pg.close(),
    raw: pg,
  };
  return database;
}

async function seedTenant(database, { email } = {}) {
  const u = await database.query(
    `INSERT INTO users (email, password_hash) VALUES ($1, 'x') RETURNING id`,
    [email || `t-${Math.random().toString(36).slice(2)}@example.test`],
  );
  return u.rows[0].id;
}

async function seedConversation(database, userId, sender) {
  const r = await database.query(
    `INSERT INTO conversations (user_id, sender, phone_number) VALUES ($1, $2, $3) RETURNING id`,
    [userId, sender, sender.replace(/@.*/, '')],
  );
  return r.rows[0].id;
}

module.exports = { createRealDb, seedTenant, seedConversation };
