package feed

import (
	"encoding/json"
	"errors"
)

// Cursor is where a subscription resumes: after Seq, the seq of the last
// change it heard, when Known. The zero Cursor starts from the present.
type Cursor struct {
	Seq   int64
	Known bool
}

// message is what the Worker sends on the change feed: a change with its
// seq, a resync with the seq it resumes from, or only a seq, which tells a
// new subscription where it starts.
type message struct {
	Seq    *int64          `json:"seq"`
	Change json.RawMessage `json:"change"`
	Resync bool            `json:"resync"`
}

// resyncChange is the change that asks blanc to reload everything.
const resyncChange = `{"entity":"","op":"resync","list_id":0,"ref":""}`

var errUnreadable = errors.New("the message has no seq")

func parseMessage(payload []byte) (message, route, error) {
	var msg message
	if err := json.Unmarshal(payload, &msg); err != nil {
		return message{}, route{}, err
	}
	if msg.Seq == nil {
		return message{}, route{}, errUnreadable
	}
	var r route
	if msg.Change != nil {
		if err := json.Unmarshal(msg.Change, &r); err != nil {
			return message{}, route{}, err
		}
	}
	return msg, r, nil
}
