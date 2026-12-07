import 'dotenv/config';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import pg from 'pg';
import { assertLifecycleTestTarget, verifyLifecycleTestIdentity } from '../src/database/lifecycleTestSafety.js';

// Read-only, dedicated-local-database manifest. Row contents never leave memory;
// output contains counts and SHA-256 digests, not users, credentials or tokens.
assertLifecycleTestTarget(process.env.DATABASE_URL);
const [mode, file] = process.argv.slice(2);
assert.ok(['capture', 'compare'].includes(mode) && file, 'Use capture|compare and a private temporary manifest path');
const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
try {
  await client.connect(); await verifyLifecycleTestIdentity(client);
  await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  const { rows: tables } = await client.query("SELECT tablename FROM pg_tables WHERE schemaname='public' ORDER BY tablename");
  const manifest = {};
  for (const { tablename } of tables) {
    const quoted = '"' + tablename.replaceAll('"', '""') + '"';
    const { rows } = await client.query(`SELECT to_jsonb(t)::text AS row FROM public.${quoted} t ORDER BY to_jsonb(t)::text`);
    const hash = createHash('sha256'); rows.forEach(r => hash.update(r.row + '\n'));
    manifest[tablename] = { count: rows.length, sha256: hash.digest('hex') };
  }
  const schema = await client.query(`SELECT table_name,column_name,data_type,is_nullable,column_default
    FROM information_schema.columns WHERE table_schema='public' ORDER BY table_name,ordinal_position`);
  const definitions = await client.query(`SELECT c.relname,pg_get_constraintdef(k.oid) AS definition
    FROM pg_constraint k JOIN pg_class c ON c.oid=k.conrelid JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname='public' ORDER BY c.relname,k.conname`);
  manifest.schema = { sha256: createHash('sha256').update(JSON.stringify([schema.rows, definitions.rows])).digest('hex') };
  await client.query('COMMIT');
  if (mode === 'capture') await writeFile(file, JSON.stringify(manifest), { flag: 'wx', mode: 0o600 });
  else assert.deepEqual(manifest, JSON.parse(await readFile(file, 'utf8')), 'Database baseline changed');
  console.log(JSON.stringify({ mode, unchanged: mode === 'compare', tables: Object.fromEntries(Object.entries(manifest).filter(([k]) => k !== 'schema').map(([k,v]) => [k,v.count])) }));
} finally { await client.end(); }
