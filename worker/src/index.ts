import { createContainer } from './container.ts';
import type { Bindings } from './env.ts';
import { createApp } from './http/app.ts';
import { memoizeByEnv } from './memoizeByEnv.ts';

export { ChangeFeed } from './feed/changeFeed.ts';

export default {
  fetch: createApp(memoizeByEnv(createContainer)).fetch,
} satisfies ExportedHandler<Bindings>;
