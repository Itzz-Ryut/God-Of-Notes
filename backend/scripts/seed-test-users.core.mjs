import assert from 'node:assert/strict';
import { hashPassword } from '../src/modules/auth/password.js';
import { assertLifecycleTestTarget, verifyLifecycleTestIdentity } from '../src/database/lifecycleTestSafety.js';

// Owns its transaction. The CLI keeps its fixed names; tests use fresh names
// through this internal entry point, not an environment/production override.
export async function seedLocalTestUsers(client, password, namespace = '') {
  assert.equal(process.env.NODE_ENV, 'development', 'Seed requires NODE_ENV=development');
  assertLifecycleTestTarget(process.env.DATABASE_URL);
  assert.ok(namespace === '' || /^[a-f0-9]{12}$/.test(namespace), 'Invalid test namespace');
  assert.ok(typeof password === 'string' && password.length >= 12 && Buffer.byteLength(password) <= 72, 'Invalid test password');
  await verifyLifecycleTestIdentity(client);
  const accounts = ['owner', 'editor', 'viewer'].map(name => ({
    email: namespace ? `${name}.${namespace}@example.test` : `${name}@example.test`,
    username: namespace ? `lt_${name}_${namespace}` : `local_test_${name}`,
  }));
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(8145521)');
    for (const { email, username } of accounts) {
      const existing = await client.query('SELECT id,username,email_verified,EXISTS(SELECT 1 FROM password_credentials p WHERE p.user_id=users.id) AS has_password FROM users WHERE email=$1 FOR UPDATE', [email]);
      if (existing.rows.length) {
        assert.equal(existing.rows[0].username, username, 'Seed address belongs to an unexpected account');
        assert.ok(existing.rows[0].email_verified && existing.rows[0].has_password, 'Existing seed account is not verified or lacks a password');
        continue;
      }
      const { rows: [user] } = await client.query(`INSERT INTO users(username,email,email_verified,identity_color)
        VALUES($1,$2,TRUE,'#547D74') RETURNING id`, [username, email]);
      await client.query('INSERT INTO password_credentials(user_id,password_hash) VALUES($1,$2)', [user.id, await hashPassword(password)]);
    }
    await client.query('COMMIT');
    return accounts;
  } catch (error) { await client.query('ROLLBACK').catch(() => {}); throw error; }
}
