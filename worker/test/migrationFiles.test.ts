import assert from 'node:assert/strict';
import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { MIGRATIONS_DIRECTORY, migrations } from './support/migrations.ts';

// The shared migrate-d1 workflow applies only the files whose names match this
// and refuses to run when any .sql file does not.
const NAME = /^[0-9]{4}_[A-Za-z0-9_.-]+\.sql$/;

// D1 refuses a statement of 100 KB or more. A file below that size keeps every
// statement in it below the limit too.
const MAX_FILE_BYTES = 100_000;

const CLOSING_QUOTE: Readonly<Record<string, string>> = { "'": "'", '"': '"', '`': '`', '[': ']' };

// endsWithSemicolon reports whether the last thing in sql outside comments is a
// semicolon. A string, quoted name or block comment left open fails too: the
// workflow appends the insert that records the file, which would land inside it.
function endsWithSemicolon(sql: string): boolean {
  let last = '';
  let i = 0;
  while (i < sql.length) {
    const c = sql[i];
    if (sql.startsWith('--', i)) {
      const end = sql.indexOf('\n', i);
      i = end === -1 ? sql.length : end + 1;
    } else if (sql.startsWith('/*', i)) {
      const end = sql.indexOf('*/', i + 2);
      if (end === -1) return false;
      i = end + 2;
    } else if (c in CLOSING_QUOTE) {
      const end = sql.indexOf(CLOSING_QUOTE[c], i + 1);
      if (end === -1) return false;
      last = sql[end];
      i = end + 1;
    } else {
      if (c.trim() !== '') last = c;
      i++;
    }
  }
  return last === ';';
}

describe('migration files', () => {
  it('are the only files in worker/migrations', () => {
    for (const entry of readdirSync(MIGRATIONS_DIRECTORY, { withFileTypes: true })) {
      assert.ok(entry.isFile() && entry.name.endsWith('.sql'), `${entry.name} is not a .sql file`);
    }
  });

  it('are named like 0001_description.sql', () => {
    for (const { name } of migrations()) assert.match(name, NAME);
  });

  it('end their last statement with a semicolon', () => {
    for (const { name, sql } of migrations()) assert.ok(endsWithSemicolon(sql), name);
  });

  it('are smaller than 100 KB', () => {
    for (const { name } of migrations()) {
      const bytes = statSync(join(MIGRATIONS_DIRECTORY, name)).size;
      assert.ok(bytes < MAX_FILE_BYTES, `${name} has ${bytes} bytes`);
    }
  });
});

describe('the semicolon check', () => {
  it('accepts a last statement that ends with a semicolon, comments after it included', () => {
    assert.ok(endsWithSemicolon('CREATE TABLE t (a);\n'));
    assert.ok(endsWithSemicolon('CREATE TABLE t (a); -- done\n/* end */\n'));
    assert.ok(endsWithSemicolon("INSERT INTO t VALUES ('a--b', '/*');"));
  });

  it('refuses a missing semicolon, or one inside a comment or string', () => {
    assert.ok(!endsWithSemicolon('CREATE TABLE t (a);\nCREATE TABLE u (b)\n'));
    assert.ok(!endsWithSemicolon('CREATE TABLE t (a) -- ;\n'));
    assert.ok(!endsWithSemicolon("INSERT INTO t VALUES (';')"));
  });

  it('refuses a block comment or string left open', () => {
    assert.ok(!endsWithSemicolon('CREATE TABLE t (a); /* open'));
    assert.ok(!endsWithSemicolon("CREATE TABLE t (a); SELECT ';"));
  });
});
