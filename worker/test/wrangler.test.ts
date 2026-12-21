import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { unstable_readConfig } from 'wrangler';

const config = unstable_readConfig({ config: join(import.meta.dirname, '..', 'wrangler.jsonc') });

// Production uploads the Worker with Terraform, which keeps its own copy of
// the binding and of the latest migration step.
const terraform = readFileSync(join(import.meta.dirname, '..', '..', 'infra', 'main.tf'), 'utf8');

// terraformStrings answers the strings quoted inside the first match of
// pattern in infra/main.tf.
function terraformStrings(pattern: RegExp): string[] {
  const match = pattern.exec(terraform);
  assert.ok(match !== null, `infra/main.tf has no ${pattern}`);
  return [...match[0].matchAll(/"([^"]*)"/g)].map((quoted) => quoted[1]!);
}

// replayMigrations replays the Durable Object migrations and answers the
// classes they leave and the classes they deleted.
function replayMigrations(): { live: Set<string>; deleted: Set<string> } {
  const live = new Set<string>();
  const deleted = new Set<string>();
  for (const migration of config.migrations) {
    for (const name of migration.deleted_classes ?? []) {
      live.delete(name);
      deleted.add(name);
    }
    for (const name of [
      ...(migration.new_classes ?? []),
      ...(migration.new_sqlite_classes ?? []),
    ]) {
      assert.ok(!deleted.has(name), `${name} is created again after it was deleted`);
      live.add(name);
    }
  }
  return { live, deleted };
}

describe('the Durable Object of the change feed', () => {
  const feed = config.durable_objects.bindings.find((binding) => binding.name === 'RELAY');

  it('is a class the migrations create and have not deleted', () => {
    assert.ok(feed !== undefined);
    assert.ok(replayMigrations().live.has(feed.class_name), feed.class_name);
  });

  it('starts with empty storage along with the recreated database: the class used before is deleted', () => {
    assert.ok(replayMigrations().deleted.has('ChangeFeed'));
  });

  it('is the same in the Terraform that uploads the Worker', () => {
    const previous = config.migrations.at(-2)!;
    const last = config.migrations.at(-1)!;

    assert.deepEqual(terraformStrings(/name = "RELAY".*class_name = "[^"]*"/), [
      'RELAY',
      'durable_object_namespace',
      feed!.class_name,
    ]);
    assert.deepEqual(terraformStrings(/old_tag += "[^"]*"/), [previous.tag]);
    assert.deepEqual(terraformStrings(/new_tag += "[^"]*"/), [last.tag]);
    assert.deepEqual(terraformStrings(/deleted_classes += \[[^\]]*\]/), last.deleted_classes);
    assert.deepEqual(terraformStrings(/new_sqlite_classes += \[[^\]]*\]/), last.new_sqlite_classes);
  });
});
