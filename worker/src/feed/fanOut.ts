import { inScope, type Change, type ChangeScope } from '../domain/change.ts';

export interface Peer {
  readonly scope: ChangeScope;
  send(payload: string): void;
  close(): void;
}

export function fanOut(peers: Iterable<Peer>, changes: readonly Change[]): number {
  const encoded = changes.map((change) => ({ change, payload: JSON.stringify(change) }));
  let sent = 0;
  for (const peer of peers) {
    for (const { change, payload } of encoded) {
      if (!inScope(change, peer.scope)) continue;
      try {
        peer.send(payload);
        sent++;
      } catch (error) {
        console.warn('change not sent to a subscriber; closing it', { message: String(error) });
        peer.close();
        break;
      }
    }
  }
  return sent;
}
