package backend

import (
	"context"
	"encoding/json"
	"sync"
)

// seeder makes sure the built-in statuses exist, once per connection. It
// starts in the background at initialize. Writes and status reads wait for
// it; other reads do not. A failed attempt is not remembered: the next call
// that waits tries again.
type seeder struct {
	ctx  context.Context
	seed func(ctx context.Context) (json.RawMessage, error)

	mu      sync.Mutex
	done    bool
	attempt *seedAttempt
}

type seedAttempt struct {
	finished chan struct{}
	result   json.RawMessage
	err      error
}

func newSeeder(ctx context.Context, seed func(ctx context.Context) (json.RawMessage, error)) *seeder {
	return &seeder{ctx: ctx, seed: seed}
}

// start begins seeding unless it is done or under way.
func (s *seeder) start() {
	s.current()
}

// wait returns once the statuses are seeded, or when ctx ends. When it
// waited for an attempt, it returns that attempt's result: every status as
// stored when the seed committed. It returns no result when the seed had
// finished before.
func (s *seeder) wait(ctx context.Context) (json.RawMessage, error) {
	attempt := s.current()
	if attempt == nil {
		return nil, nil
	}
	select {
	case <-attempt.finished:
		return attempt.result, attempt.err
	case <-ctx.Done():
		return nil, ctx.Err()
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
	attempt.result, attempt.err = s.seed(s.ctx)
	s.mu.Lock()
	s.done = attempt.err == nil
	s.attempt = nil
	s.mu.Unlock()
	close(attempt.finished)
}
