package feed

import "time"

// SetConfirmTimeout sets how long a watch waits for the Worker to confirm
// its scope. Call it before the first subscription.
func (h *Hub) SetConfirmTimeout(timeout time.Duration) { h.confirmTimeout = timeout }
