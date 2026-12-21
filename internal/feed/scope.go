package feed

import "slices"

const MaxScopeLists = 100

type Scope struct {
	AllLists bool    `json:"all_lists"`
	ListIDs  []int64 `json:"list_ids"`
}

// route holds the fields of a change that decide who hears it. The change
// itself is passed on to blanc as the Worker sent it.
type route struct {
	Entity         string `json:"entity"`
	Op             string `json:"op"`
	ListID         int64  `json:"list_id"`
	PreviousListID int64  `json:"previous_list_id"`
}

const entityItem = "item"

func (r route) inScope(scope Scope) bool {
	if r.Entity != entityItem || scope.AllLists {
		return true
	}
	return slices.Contains(scope.ListIDs, r.ListID) ||
		(r.PreviousListID != 0 && slices.Contains(scope.ListIDs, r.PreviousListID))
}

func (s Scope) forWorker() (sent Scope, widened bool) {
	if len(s.ListIDs) <= MaxScopeLists {
		return Scope{AllLists: s.AllLists, ListIDs: append([]int64{}, s.ListIDs...)}, false
	}
	return Scope{AllLists: true, ListIDs: []int64{}}, !s.AllLists
}

// covers tells whether every item change that scope passes also passes s.
func (s Scope) covers(scope Scope) bool {
	if s.AllLists {
		return true
	}
	if scope.AllLists {
		return false
	}
	for _, id := range scope.ListIDs {
		if !slices.Contains(s.ListIDs, id) {
			return false
		}
	}
	return true
}
