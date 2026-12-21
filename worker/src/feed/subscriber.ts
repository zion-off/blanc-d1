import { EMPTY_SCOPE, inScope, type ChangeScope, type RecordedChange } from '../domain/change.ts';

// EncodedChange is a change with the message that delivers it, encoded once
// for every subscriber.
export type EncodedChange = RecordedChange & { payload: string };

export function encode(changes: readonly RecordedChange[]): EncodedChange[] {
  return changes.map((recorded) => ({
    ...recorded,
    payload: JSON.stringify({ seq: recorded.seq, change: recorded.change }),
  }));
}

// A subscriber is waiting for the scope it resumes with, catching up on the
// changes it missed, live: hearing each change as it is relayed, or closed
// after its socket failed.
export type Phase = 'waiting' | 'catching_up' | 'live' | 'closed';

export interface Subscriber {
  readonly phase: Phase;
  // cursor is the seq up to which the subscriber has heard every change.
  readonly cursor: number;
  watch(scope: ChangeScope): void;
  deliver(changes: readonly EncodedChange[]): void;
  resync(seq: number): void;
  goLive(): void;
}

// The state a socket keeps across hibernation, in its attachment.
export type SocketState = { scope: ChangeScope; cursor: number; phase: Phase };

export interface Socket {
  send(message: string): void;
  close(code: number, reason: string): void;
  serializeAttachment(value: unknown): void;
  deserializeAttachment(): unknown;
}

const INTERNAL_ERROR = 1011;

const EVERY_LIST: ChangeScope = { all_lists: true, list_ids: [] };

const position = (seq: number): string => JSON.stringify({ seq });

// SocketSubscriber is a subscriber on a WebSocket of the change feed. It
// sends one message per change, {"seq": N, "change": {...}}, a position
// {"seq": N} when it starts from the present or skipped changes outside its
// scope, {"seq": N, "watched": true} when a scope it was sent took effect,
// and {"seq": N, "resync": true} when it missed changes it can no longer
// hear.
export class SocketSubscriber implements Subscriber {
  readonly #socket: Socket;

  constructor(socket: Socket) {
    this.#socket = socket;
  }

  // startLive subscribes a new socket to the changes after seq, where the
  // log is now. It is live at once and is told where it starts. Until it
  // sends a scope it hears every list, so a client that narrows the scope
  // need not wait for the confirmation.
  static startLive(socket: Socket, seq: number): SocketSubscriber {
    const subscriber = SocketSubscriber.#start(socket, seq, 'live', EVERY_LIST);
    subscriber.#send(position(seq));
    return subscriber;
  }

  // resume subscribes a new socket to the changes after cursor, the last seq
  // its client heard. It waits for its scope before it catches up.
  static resume(socket: Socket, cursor: number): SocketSubscriber {
    return SocketSubscriber.#start(socket, cursor, 'waiting', EMPTY_SCOPE);
  }

  static #start(
    socket: Socket,
    cursor: number,
    phase: Phase,
    scope: ChangeScope,
  ): SocketSubscriber {
    const subscriber = new SocketSubscriber(socket);
    subscriber.#save({ scope, cursor, phase });
    return subscriber;
  }

  get phase(): Phase {
    return this.#state().phase;
  }

  get cursor(): number {
    return this.#state().cursor;
  }

  get scope(): ChangeScope {
    return this.#state().scope;
  }

  // watch replaces the scope and confirms it, so the client knows that every
  // change after the confirmation is chosen by the new scope.
  watch(scope: ChangeScope): void {
    const state = this.#state();
    this.#save({ ...state, scope, phase: state.phase === 'waiting' ? 'catching_up' : state.phase });
    this.#send(JSON.stringify({ seq: state.cursor, watched: true }));
  }

  // deliver sends the changes after the cursor that the scope passes. When
  // it sent none of the last ones, it sends the position it reached, so a
  // client that reconnects resumes there rather than further back.
  deliver(changes: readonly EncodedChange[]): void {
    const state = this.#state();
    let cursor = state.cursor;
    let heard = state.cursor;
    for (const { seq, change, payload } of changes) {
      if (seq <= cursor) continue;
      if (inScope(change, state.scope)) {
        if (!this.#send(payload)) return;
        heard = seq;
      }
      cursor = seq;
    }
    if (heard < cursor && !this.#send(position(cursor))) return;
    this.#save({ ...state, cursor });
  }

  resync(seq: number): void {
    this.#save({ ...this.#state(), cursor: seq, phase: 'live' });
    this.#send(JSON.stringify({ seq, resync: true }));
  }

  goLive(): void {
    this.#save({ ...this.#state(), phase: 'live' });
  }

  #send(message: string): boolean {
    try {
      this.#socket.send(message);
      return true;
    } catch (error) {
      console.warn('change not sent to a subscriber; closing it', { message: String(error) });
      this.#save({ ...this.#state(), phase: 'closed' });
      this.#socket.close(INTERNAL_ERROR, 'delivery failed');
      return false;
    }
  }

  #state(): SocketState {
    return this.#socket.deserializeAttachment() as SocketState;
  }

  #save(state: SocketState): void {
    this.#socket.serializeAttachment(state);
  }
}
