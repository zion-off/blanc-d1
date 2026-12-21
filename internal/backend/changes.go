package backend

import (
	"context"
	"encoding/json"
	"errors"

	"github.com/zion-off/blanc-d1/internal/feed"
	"github.com/zion-off/blanc-d1/internal/jsonrpc"
)

type subscriptionParams struct {
	SubscriptionID string `json:"subscription_id"`
}

type watchParams struct {
	SubscriptionID string     `json:"subscription_id"`
	Scope          feed.Scope `json:"scope"`
}

func (b *Backend) subscribe(ctx context.Context, hub *feed.Hub, raw json.RawMessage) (json.RawMessage, error) {
	var params subscriptionParams
	if err := json.Unmarshal(raw, &params); err != nil || params.SubscriptionID == "" {
		return nil, &jsonrpc.Error{Code: jsonrpc.CodeInvalidParams, Message: "changes.subscribe needs a subscription_id"}
	}
	err := hub.Subscribe(ctx, params.SubscriptionID)
	switch {
	case errors.Is(err, feed.ErrDuplicate):
		return nil, &jsonrpc.Error{Code: jsonrpc.CodeDomain, Kind: "already_exists", Message: "subscription " + params.SubscriptionID + " already exists"}
	case err != nil:
		rpcErr := translate(methodSubscribe, err)
		b.log.Warn("subscribe failed", "kind", rpcErr.Kind, "error", err)
		return nil, rpcErr
	}
	b.log.Info("subscription opened", "subscription_id", params.SubscriptionID)
	return json.Marshal(params)
}

func (b *Backend) unsubscribe(hub *feed.Hub, raw json.RawMessage) (json.RawMessage, error) {
	var params subscriptionParams
	if err := json.Unmarshal(raw, &params); err != nil || params.SubscriptionID == "" {
		return nil, &jsonrpc.Error{Code: jsonrpc.CodeInvalidParams, Message: "changes.unsubscribe needs a subscription_id"}
	}
	if err := hub.Unsubscribe(params.SubscriptionID); err != nil {
		return nil, &jsonrpc.Error{Code: jsonrpc.CodeDomain, Kind: "not_found", Message: "subscription " + params.SubscriptionID + " not found"}
	}
	b.log.Info("subscription closed", "subscription_id", params.SubscriptionID)
	return nil, nil
}

func (b *Backend) HandleNotification(ctx context.Context, method string, raw json.RawMessage) {
	if method != methodWatch {
		b.log.Debug("ignoring an unknown notification", "method", method)
		return
	}
	conn := b.conn.Load()
	if conn == nil {
		b.log.Debug("ignoring a watch before initialize")
		return
	}
	var params watchParams
	if err := json.Unmarshal(raw, &params); err != nil {
		b.log.Warn("ignoring an unreadable watch", "error", err)
		return
	}
	conn.hub.Watch(ctx, params.SubscriptionID, params.Scope)
}
