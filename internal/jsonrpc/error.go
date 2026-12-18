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
}

func (e *Error) Error() string { return e.Message }

func (e *Error) payload() errorPayload {
	payload := errorPayload{Code: e.Code, Message: e.Message}
	if e.Kind != "" {
		payload.Data = &errorData{Kind: e.Kind}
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
