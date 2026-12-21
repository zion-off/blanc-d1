package feed

// Cursor is where a subscription resumes: after Seq, the seq of the last
// change it heard, when Known. The zero Cursor starts from the present.
type Cursor struct {
	Seq   int64
	Known bool
}
