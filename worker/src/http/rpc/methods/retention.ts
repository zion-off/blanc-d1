import { z } from 'zod';
import { retentionChangeSchema } from '../../../domain/retention.ts';
import { methodsOf } from '../method.ts';

const { read, write } = methodsOf('retention');

// Retention is no record and sends no change, so setting it reports no seq.
export const retentionMethods = [
  read('retention.get', z.object({}), (retention) => retention.get()),
  write('retention.set', retentionChangeSchema, async (retention, change) => ({
    value: await retention.set(change),
    seq: null,
  })),
];
