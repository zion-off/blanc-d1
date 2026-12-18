import { createContainer } from './container.ts';
import type { Bindings } from './env.ts';
import { createApp } from './http/app.ts';

export default {
  fetch: createApp(createContainer).fetch,
} satisfies ExportedHandler<Bindings>;
