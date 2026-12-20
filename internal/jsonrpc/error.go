package jsonrpc

import "encoding/json"

const (
	CodeParse          = -32700
	CodeInvalidRequest = -32600
	CodeMethodNotFound = -32601
	CodeInvalidParams  = -32602
	CodeNotInitialized = -32002
	CodeCancelled      = -32800
	CodeDomain         = -32000
)

type Error struct {
	Code    int
	Message string
	Kind    string
	// Entry names the entry of a batch write that failed, if one did.
	Entry *Entry
}

// Entry is an entry of a batch write: its position, counted from 0, and the
// id of the item it names, or 0 when it names none.
type Entry struct {
	Index int   `json:"index"`
	ID    int64 `json:"id,omitempty"`
}

func (e *Error) Error() string { return e.Message }

func (e *Error) payload() errorPayload {
	payload := errorPayload{Code: e.Code, Message: e.Message}
	if e.Kind != "" {
		payload.Data = &errorData{Kind: e.Kind, Entry: e.Entry}
	}
	return payload
}

type errorPayload struct {
	Code    int        `json:"code"`
	Message string     `json:"message"`
	Data    *errorData `json:"data,omitempty"`
}

type errorData struct {
	Kind string `json:"kind"`
	*Entry
}

type request struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id"`
	Method  string          `json:"method"`
	Params  json.RawMessage `json:"params"`
}

type response struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id"`
	Result  json.RawMessage `json:"result"`
}

type errorResponse struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id"`
	Error   errorPayload    `json:"error"`
}
