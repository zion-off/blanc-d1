import type { CredentialVerifier } from './credentialVerifier.ts';

const encoder = new TextEncoder();

async function digest(value: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(value)));
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  let difference = a.length ^ b.length;
  for (let i = 0; i < a.length && i < b.length; i++) difference |= a[i] ^ b[i];
  return difference === 0;
}

export class BearerTokenVerifier implements CredentialVerifier {
  readonly #accepted: Promise<Uint8Array[]>;

  constructor(accepted: readonly string[]) {
    this.#accepted = Promise.all(accepted.filter((token) => token !== '').map(digest));
  }

  async verify(presented: string): Promise<boolean> {
    const presentedDigest = await digest(presented);
    let matched = false;
    for (const accepted of await this.#accepted) {
      matched = sameBytes(presentedDigest, accepted) || matched;
    }
    return matched;
  }
}
