import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import {
  createHarness,
  type Harness,
  itemParams,
  itemUpdate,
  listParams,
  listUpdate,
} from './support/harness.ts';

type Fields = Record<string, unknown>;
type Stored = { id: number; updated_at: string; created_at: string };

type Subject = {
  key: 'list' | 'item';
  pick(reply: any): Stored & Fields;
  byId(stored: Stored): unknown;
  updateFields: string[];
  creatorAfterUpdate: string;
  create: string;
  update: string;
  get: string;
  newParams(extra?: Fields): unknown;
  updateParams(stored: Stored, extra?: Fields): unknown;
  reads(stored: Stored): Promise<Stored[]>;
};

const authorship = (record: Fields) => ({
  created_by: record.created_by,
  updated_by: record.updated_by,
  meta: record.meta,
});

const manyKeys = (count: number) =>
  Object.fromEntries(Array.from({ length: count }, (_, i) => [`k${i}`, 'v']));

const violations: Record<string, Fields> = {
  'an empty author': { created_by: '' },
  'an author of 101 characters': { updated_by: 'a'.repeat(101) },
  'an author of 101 code points': { created_by: '😀'.repeat(101) },
  'an author with leading whitespace': { created_by: ' sam' },
  'an author with trailing whitespace': { updated_by: 'sam ' },
  'an author with a line break': { updated_by: 'sam\nlee' },
  'an author with a control character': { created_by: 'sam\u0000' },
  'an author that is not a string': { created_by: 7 },
  'a key that is empty': { meta: { '': 'v' } },
  'a key of 65 characters': { meta: { ['k'.repeat(65)]: 'v' } },
  'a key with an uppercase letter': { meta: { Key: 'v' } },
  'a key that starts with a dot': { meta: { '.key': 'v' } },
  'a key with a space': { meta: { 'a b': 'v' } },
  'the key __proto__': { meta: JSON.parse('{"__proto__":"v"}') },
  'more than 32 keys': { meta: manyKeys(33) },
  'a value of 1025 characters': { meta: { k: 'v'.repeat(1_025) } },
  'a value with a line break': { meta: { k: 'a\nb' } },
  'a value with a control character': { meta: { k: 'a\u0007' } },
  'a value that is not a string': { meta: { k: 1 } },
  'meta that is not an object': { meta: ['k'] },
};

describe('authorship and metadata', () => {
  let h: Harness;
  let listId: number;

  beforeEach(async () => {
    h = await createHarness();
    listId = (await h.ok('lists.create', listParams('Parent'))).list.id;
  });

  const subjects = (): Subject[] => [
    {
      key: 'list',
      pick: (reply) => reply.list,
      byId: (stored) => ({ id: stored.id }),
      updateFields: ['updated_by', 'meta'],
      creatorAfterUpdate: 'alice',
      create: 'lists.create',
      update: 'lists.update',
      get: 'lists.get',
      newParams: (extra) => listParams('Work', extra),
      updateParams: listUpdate,
      reads: async (stored) => [
        (await h.ok('lists.get', { id: stored.id })).list,
        (await h.ok('lists.find_by_name', { name: 'Work' })).list,
        (await h.ok('lists.all')).lists.find((l: Stored) => l.id === stored.id),
        (await h.ok('lists.summaries')).lists.find((l: Stored) => l.id === stored.id),
      ],
    },
    {
      key: 'item',
      pick: (reply) => reply.items[0],
      byId: (stored) => ({ ids: [stored.id] }),
      updateFields: ['created_by', 'updated_by', 'meta'],
      creatorAfterUpdate: 'mallory',
      create: 'items.create',
      update: 'items.update',
      get: 'items.get',
      newParams: (extra) => itemParams(listId, 'write', extra),
      updateParams: (stored, extra) => itemUpdate({ ...stored, list_id: listId }, extra),
      reads: async (stored) => [
        await h.stored(stored.id),
        (await h.ok('items.by_lists', { scope: { list_ids: [listId] } })).lists[0].items[0],
      ],
    },
  ];

  for (const subject of subjects()) {
    describe(`on a ${subject.key}`, () => {
      const create = async (extra: Fields = {}): Promise<Stored & Fields> =>
        subject.pick(await h.ok(subject.create, subject.newParams(extra)));
      const read = async (stored: Stored): Promise<Stored & Fields> =>
        subject.pick(await h.ok(subject.get, subject.byId(stored)));

      it('stores the three fields as given on create and returns them from every read', async () => {
        const meta = { source: 'cli', 'ticket.id': '42', empty: '' };

        const created = await create({ created_by: 'alice', updated_by: 'bob', meta });

        assert.deepEqual(authorship(created), { created_by: 'alice', updated_by: 'bob', meta });
        for (const stored of await subject.reads(created)) {
          assert.deepEqual(authorship(stored), authorship(created));
        }
      });

      it('applies the fields that an update takes and never touches created_at', async () => {
        const stored = await create({ created_by: 'alice', meta: { a: '1', b: '2' } });
        const later = '2026-02-03T04:05:06.654321Z';

        await h.ok(
          subject.update,
          subject.updateParams(stored, {
            created_by: 'mallory',
            created_at: '1999-01-01T00:00:00Z',
            updated_by: 'bob',
            updated_at: later,
            meta: { b: '3', c: '4' },
          }),
        );

        const after = await read(stored);
        assert.deepEqual(authorship(after), {
          created_by: subject.creatorAfterUpdate,
          updated_by: 'bob',
          meta: { b: '3', c: '4' },
        });
        assert.deepEqual([after.created_at, after.updated_at], [stored.created_at, later]);
      });

      it('clears the metadata when an empty object is sent', async () => {
        const stored = await create({ meta: { a: '1' } });

        await h.ok(subject.update, subject.updateParams(stored, { meta: {} }));

        assert.deepEqual((await read(stored)).meta, {});
      });

      it('refuses a stale write without changing the metadata or the author', async () => {
        const stored = await create({ meta: { a: '1' } });
        const later = '2026-02-03T04:05:06.000001Z';
        await h.ok(
          subject.update,
          subject.updateParams(stored, { updated_at: later, meta: { a: '2' } }),
        );

        const stale = await h.call(
          subject.update,
          subject.updateParams(stored, {
            created_by: 'mallory',
            updated_by: 'bob',
            meta: { a: '3' },
          }),
        );

        assert.equal(stale.body.error.kind, 'conflict');
        const after = await read(stored);
        assert.deepEqual(
          [after.created_by, after.updated_by, after.meta],
          ['alice', 'alice', { a: '2' }],
        );
      });

      it('accepts the longest author, 32 keys, and the longest key and value', async () => {
        const meta = { ...manyKeys(31), ['k'.repeat(64)]: 'v'.repeat(1_024) };
        const author = '😀'.repeat(100);

        const created = await create({ created_by: author, updated_by: author, meta });

        assert.deepEqual(authorship(created), { created_by: author, updated_by: author, meta });
      });

      it('requires all three fields on create and the ones that change on update', async () => {
        const stored = await create();

        for (const field of ['created_by', 'updated_by', 'meta']) {
          const reply = await h.call(subject.create, subject.newParams({ [field]: undefined }));
          assert.equal(reply.status, 422, field);
          assert.match(reply.body.error.message, new RegExp(field), field);
        }
        for (const field of subject.updateFields) {
          const reply = await h.call(
            subject.update,
            subject.updateParams(stored, { [field]: undefined }),
          );
          assert.equal(reply.status, 422, field);
        }
      });

      for (const [name, extra] of Object.entries(violations)) {
        it(`answers invalid for ${name} on create`, async () => {
          const reply = await h.call(subject.create, subject.newParams(extra));

          assert.equal(reply.status, 422);
          assert.equal(reply.body.error.kind, 'invalid');
        });

        if (!Object.keys(extra).every((field) => subject.updateFields.includes(field))) continue;
        it(`answers invalid for ${name} on update`, async () => {
          const stored = await create();

          const reply = await h.call(subject.update, subject.updateParams(stored, extra));

          assert.equal(reply.status, 422);
          assert.equal(reply.body.error.kind, 'invalid');
        });
      }
    });
  }
});
