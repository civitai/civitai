package hydrate

import (
	"context"
	"errors"
	"fmt"
	"reflect"
	"testing"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgtype"
)

// pgxRows is a pgx.Rows over binary-encoded column values that decodes them with pgx's own codecs,
// the way pgx's rows do (rows.go, baseRows): Values through each type's Codec.DecodeValue (a new []any
// of boxed values per row), Scan through cached ScanPlans with a nil destination skipped. Unlike
// testkit.Rows (literal Go values, Values returning the stored slice), what a lookup allocates here
// is what it allocates on a real connection, minus the network read; and a Scan target that pgx
// would refuse for a column's type fails here too.
type pgxRows struct {
	m      *pgtype.Map
	fields []pgconn.FieldDescription
	data   [][][]byte
	i      int
	err    error
	plans  []pgtype.ScanPlan
	types  []reflect.Type
}

// pgxColumn is one column of a pgxRows: its name and type OID.
type pgxColumn struct {
	name string
	oid  uint32
}

// newPgxRows encodes rows (Go values, nil for NULL) in the binary format of each column's type.
func newPgxRows(tb testing.TB, cols []pgxColumn, rows [][]any) *pgxRows {
	tb.Helper()
	m := pgtype.NewMap()
	r := &pgxRows{m: m, i: -1}
	for _, c := range cols {
		r.fields = append(r.fields, pgconn.FieldDescription{Name: c.name, DataTypeOID: c.oid, Format: pgtype.BinaryFormatCode})
	}
	for _, row := range rows {
		if len(row) != len(cols) {
			tb.Fatalf("pgxRows: %d values for %d columns", len(row), len(cols))
		}
		enc := make([][]byte, len(row))
		for j, v := range row {
			if v == nil {
				continue
			}
			b, err := m.Encode(cols[j].oid, pgtype.BinaryFormatCode, v, nil)
			if err != nil {
				tb.Fatalf("pgxRows: encode %v as %d: %v", v, cols[j].oid, err)
			}
			if b == nil {
				b = []byte{}
			}
			enc[j] = b
		}
		r.data = append(r.data, enc)
	}
	return r
}

// reset rewinds the rows for another read (a benchmark's next iteration).
func (r *pgxRows) reset() *pgxRows {
	r.i, r.err, r.plans, r.types = -1, nil, nil, nil
	return r
}

func (r *pgxRows) Close()                                       {}
func (r *pgxRows) Err() error                                   { return r.err }
func (r *pgxRows) CommandTag() pgconn.CommandTag                { return pgconn.CommandTag{} }
func (r *pgxRows) FieldDescriptions() []pgconn.FieldDescription { return r.fields }
func (r *pgxRows) RawValues() [][]byte                          { return r.data[r.i] }
func (r *pgxRows) Conn() *pgx.Conn                              { return nil }
func (r *pgxRows) TypeMap() *pgtype.Map                         { return r.m }

func (r *pgxRows) Next() bool {
	if r.err != nil || r.i+1 >= len(r.data) {
		return false
	}
	r.i++
	return true
}

// Values is baseRows.Values: each non-NULL column through its type's Codec.DecodeValue.
func (r *pgxRows) Values() ([]any, error) {
	vals := make([]any, 0, len(r.fields))
	for j := range r.fields {
		buf := r.data[r.i][j]
		fd := &r.fields[j]
		if buf == nil {
			vals = append(vals, nil)
			continue
		}
		dt, ok := r.m.TypeForOID(fd.DataTypeOID)
		if !ok {
			return nil, fmt.Errorf("pgxRows: no type for OID %d", fd.DataTypeOID)
		}
		v, err := dt.Codec.DecodeValue(r.m, fd.DataTypeOID, fd.Format, buf)
		if err != nil {
			r.err = err
			return nil, err
		}
		vals = append(vals, v)
	}
	return vals, nil
}

// Scan is baseRows.Scan: a plan per column, planned on the first row and again when a destination's
// type changes; a nil destination is skipped.
func (r *pgxRows) Scan(dest ...any) error {
	if len(dest) != len(r.fields) {
		r.err = fmt.Errorf("pgxRows: %d destinations for %d columns", len(dest), len(r.fields))
		return r.err
	}
	if r.plans == nil {
		r.plans = make([]pgtype.ScanPlan, len(dest))
		r.types = make([]reflect.Type, len(dest))
		for j := range dest {
			r.plans[j] = r.m.PlanScan(r.fields[j].DataTypeOID, r.fields[j].Format, dest[j])
			r.types[j] = reflect.TypeOf(dest[j])
		}
	}
	for j, d := range dest {
		if d == nil {
			continue
		}
		if r.types[j] != reflect.TypeOf(d) {
			r.plans[j] = r.m.PlanScan(r.fields[j].DataTypeOID, r.fields[j].Format, d)
			r.types[j] = reflect.TypeOf(d)
		}
		if err := r.plans[j].Scan(r.data[r.i][j], d); err != nil {
			r.err = fmt.Errorf("pgxRows: column %d (%s): %w", j, r.fields[j].Name, err)
			return r.err
		}
	}
	return nil
}

// pgxDB is a Querier answering every query with rows (rewound for each query).
type pgxDB struct{ rows *pgxRows }

func (d pgxDB) Query(context.Context, string, ...any) (pgx.Rows, error) {
	if d.rows == nil {
		return nil, errors.New("pgxDB: no rows")
	}
	return d.rows.reset(), nil
}

// imageTagPgxColumns are sqlImageTags' columns with the types the query returns them as: the ImageTag
// view's int4 ids and level, bigint vote counts, the float8 cast of score, text casts of the enums,
// and a timestamp (without time zone) lastUpvote.
var imageTagPgxColumns = []pgxColumn{
	{"imageId", pgtype.Int4OID}, {"tagId", pgtype.Int4OID}, {"tagName", pgtype.TextOID}, {"tagType", pgtype.TextOID},
	{"score", pgtype.Float8OID}, {"upVotes", pgtype.Int8OID}, {"downVotes", pgtype.Int8OID},
	{"tagNsfwLevel", pgtype.Int4OID}, {"automated", pgtype.BoolOID}, {"needsReview", pgtype.BoolOID},
	{"concrete", pgtype.BoolOID}, {"lastUpvote", pgtype.TimestampOID}, {"source", pgtype.TextOID},
}
