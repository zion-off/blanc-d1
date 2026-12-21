export interface ChangeAnnouncer {
  announce(seq: number): Promise<void>;
}

export interface SubscriberGateway {
  accept(request: Request): Promise<Response>;
}

export type FeedAccess = {
  announcer: ChangeAnnouncer;
  subscribers: SubscriberGateway;
};
