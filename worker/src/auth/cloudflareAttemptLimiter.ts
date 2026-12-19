import type { AttemptLimiter } from './attemptLimiter.ts';

export class CloudflareAttemptLimiter implements AttemptLimiter {
  readonly #binding: RateLimit;

  constructor(binding: RateLimit) {
    this.#binding = binding;
  }

  async allow(key: string): Promise<boolean> {
    const { success } = await this.#binding.limit({ key });
    return success;
  }
}
