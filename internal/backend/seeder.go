package backend

import (
	"context"
	"sync"
)

// seeder makes sure the built-in statuses exist, once per connection. It
// starts in the background at initialize; writes wait for it, reads do not.
// A failed attempt is not remembered: the next write tries again.
type seeder struct {
	ctx  context.Context
	seed func(ctx context.Context) error

	mu      sync.Mutex
	done    bool
	attempt *seedAttempt
}

type seedAttempt struct {
	finished chan struct{}
	err      error
}

func newSeeder(ctx context.Context, seed func(ctx context.Context) error) *seeder {
	return &seeder{ctx: ctx, seed: seed}
}

// start begins seeding unless it is done or under way.
func (s *seeder) start() {
	s.current()
}

// wait returns once the statuses are seeded, with the error of the attempt
// it waited for, or when ctx ends.
func (s *seeder) wait(ctx context.Context) error {
	attempt := s.current()
	if attempt == nil {
		return nil
	}
	select {
	case <-attempt.finished:
		return attempt.err
	case <-ctx.Done():
		return ctx.Err()
	}
}

func (s *seeder) current() *seedAttempt {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.done {
		return nil
	}
	if s.attempt == nil {
		s.attempt = &seedAttempt{finished: make(chan struct{})}
		go s.run(s.attempt)
	}
	return s.attempt
}

func (s *seeder) run(attempt *seedAttempt) {
	attempt.err = s.seed(s.ctx)
	s.mu.Lock()
	s.done = attempt.err == nil
	s.attempt = nil
	s.mu.Unlock()
	close(attempt.finished)
}
