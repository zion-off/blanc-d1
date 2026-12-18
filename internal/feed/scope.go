package feed

import "slices"

const MaxScopeLists = 100

type Scope struct {
	AllLists bool    `json:"all_lists"`
	ListIDs  []int64 `json:"list_ids"`
}

type Change struct {
	Entity string `json:"entity"`
	Op     string `json:"op"`
	ListID int64  `json:"list_id"`
	Ref    string `json:"ref"`
}

const (
	entityItem = "item"
	opResync   = "resync"
)

func (c Change) inScope(scope Scope) bool {
	if c.Op == opResync || c.Entity != entityItem {
		return true
	}
	return scope.AllLists || slices.Contains(scope.ListIDs, c.ListID)
}

func (s Scope) forWorker() (sent Scope, widened bool) {
	if len(s.ListIDs) <= MaxScopeLists {
		return Scope{AllLists: s.AllLists, ListIDs: append([]int64{}, s.ListIDs...)}, false
	}
	return Scope{AllLists: true, ListIDs: []int64{}}, !s.AllLists
}
