export interface AttemptLimiter {
  allow(key: string): Promise<boolean>;
}
