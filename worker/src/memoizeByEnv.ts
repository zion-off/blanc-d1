export function memoizeByEnv<E extends object, T>(factory: (env: E) => T): (env: E) => T {
  const cache = new WeakMap<E, T>();
  return (env) => {
    let value = cache.get(env);
    if (value === undefined) {
      value = factory(env);
      cache.set(env, value);
    }
    return value;
  };
}
