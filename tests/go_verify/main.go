// Package main is a Go gob decoder used for TypeScript→Go cross-validation tests.
// It reads gob bytes from stdin, decodes into the named test case's type, and
// writes a JSON result to stdout.
//
// Usage: go -C tests run ./go_verify <test_name>
// Example: go -C tests run ./go_verify struct_simple < tests/testdata/struct_simple.gob
package main

import (
	"bytes"
	"encoding/gob"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"sort"
	"time"

	"github.com/google/uuid"

	"gobts/tests/samename/a"
	"gobts/tests/samename/b"
	"gobts/tests/samename/c"
)

// --- Struct types (must match generate_testdata.go exactly) ---

// Point is a simple two-field struct.
type Point struct {
	X int
	Y int
}

// MixedStruct has fields of several different types.
type MixedStruct struct {
	Name   string
	Age    int
	Score  float64
	Active bool
}

// NestedStruct contains another struct as a field.
type NestedStruct struct {
	Label  string
	Origin Point
}

// PartialStruct is encoded with some fields left at their zero value.
type PartialStruct struct {
	Name  string
	Value int
	Extra float64
}

// Container holds an interface{} field.
type Container struct {
	Name  string
	Value interface{}
}

// HasUUID wraps a uuid.UUID field to test BinaryMarshaler encoding.
type HasUUID struct {
	ID uuid.UUID
}

// EventDuration has a time.Duration field to test GOB_DURATION encoding.
type EventDuration struct {
	Name    string
	Timeout time.Duration
}

// Event mirrors the marshaler-field struct in generate_testdata.go.
type Event struct {
	At time.Time
	ID uuid.UUID
}

// Key mirrors the map-key struct in generate_testdata.go.
type Key struct{ A, B int }

// Node, A/B and Tree are recursive: a linked list, two structs that refer
// to each other, and a struct holding a slice of itself.
type Node struct {
	V    int
	Next *Node
}
type A struct {
	Name string
	B    *B
}
type B struct {
	N int
	A *A
}
type Tree struct {
	Label string
	Kids  []Tree
}

// Leaf, Inner, Outer, Deep and Bag mirror the nested-interface types in
// generate_testdata.go.
type Leaf struct{ X int }
type Inner struct{ J interface{} }
type Outer struct {
	I    interface{}
	Tail string
}
type Deep struct{ M interface{} }
type Bag struct {
	Items  []interface{}
	ByName map[string]interface{}
}

// S, W, SM, SA and Cycles mirror the types in generate_testdata.go that
// contain themselves through collections alone.
type S []S
type W struct{ X S }
type SM map[string]SM
type SA [2][]SA
type Cycles struct {
	S S
	M SM
	A SA
}

// Celsius and Box mirror the interface-value types in generate_testdata.go.
type Celsius float64
type Box struct{ V interface{} }

// ArrPtr and ArrVal mirror the array-field structs in generate_testdata.go.
type ArrPtr struct {
	A *[3]int
	B int
}
type ArrVal struct {
	A [3]int
	B int
}

// SamePair and SameName mirror the types in generate_testdata.go that hold
// two struct types of one name. Twins holds two types whose definitions are
// identical (a.Point and c.Point), which may share a type ID.
type SamePair struct {
	A a.Pair
	B b.Pair
}
type SameName struct {
	A a.Point
	B b.Point
}
type Twins struct {
	A a.Point
	C c.Point
	M map[a.Point]c.Point
}

// HasMap mirrors the type in generate_testdata.go: an empty map field is
// sent, a nil one omitted.
type HasMap struct {
	M, N map[string]int
	X    int
}

// PointMap holds one struct type as a map's key and value; Nodes holds two
// pointers to one recursive type; WSA holds slices of the self-referential
// SA, one field reaching it through the other's element type.
type PointMap struct{ M map[Point]Point }
type Nodes struct{ A, B *Node }
type WSA struct{ G, F []SA }

// --- Result type ---

type result struct {
	Ok    bool        `json:"ok"`
	Value interface{} `json:"value,omitempty"`
	Error string      `json:"error,omitempty"`
}

func writeOK(value interface{}) {
	enc := json.NewEncoder(os.Stdout)
	enc.SetEscapeHTML(false)
	_ = enc.Encode(result{Ok: true, Value: value})
}

// typed is an interface value's Go type and value.
func typed(v interface{}) map[string]interface{} {
	return map[string]interface{}{"type": fmt.Sprintf("%T", v), "value": v}
}

func writeErr(msg string) {
	_ = json.NewEncoder(os.Stdout).Encode(result{Ok: false, Error: msg})
}

// decode is a generic helper that decodes gob bytes into a value of type T.
func decode[T any](data []byte) (T, error) {
	var v T
	return v, gob.NewDecoder(bytes.NewReader(data)).Decode(&v)
}

// decodeAll decodes values of type T until the stream ends cleanly. A stream
// that ends partway through a value is an error (io.ErrUnexpectedEOF).
func decodeAll[T any](data []byte) ([]T, error) {
	dec := gob.NewDecoder(bytes.NewReader(data))
	out := []T{}
	for {
		var v T
		err := dec.Decode(&v)
		if err == io.EOF {
			return out, nil
		}
		if err != nil {
			return nil, fmt.Errorf("decode value %d: %w", len(out), err)
		}
		out = append(out, v)
	}
}

func run(testName string, data []byte) {
	switch testName {

	// --- Scalars: bool ---
	case "scalar_bool_true", "scalar_bool_false":
		v, err := decode[bool](data)
		if err != nil {
			writeErr(err.Error())
			return
		}
		writeOK(v)

	// --- Scalars: signed int ---
	case "scalar_int_zero", "scalar_int_positive", "scalar_int_negative", "scalar_int_large":
		v, err := decode[int](data)
		if err != nil {
			writeErr(err.Error())
			return
		}
		writeOK(v)

	// --- Scalars: unsigned int ---
	case "scalar_uint", "scalar_uint_large":
		v, err := decode[uint](data)
		if err != nil {
			writeErr(err.Error())
			return
		}
		// Emit as uint64 so json.Marshal doesn't truncate large values.
		writeOK(uint64(v))

	// --- Scalars: float ---
	case "scalar_float", "scalar_float_zero", "scalar_float_negative":
		v, err := decode[float64](data)
		if err != nil {
			writeErr(err.Error())
			return
		}
		writeOK(v)

	// --- Scalars: complex ---
	case "scalar_complex":
		v, err := decode[complex128](data)
		if err != nil {
			writeErr(err.Error())
			return
		}
		// encoding/json doesn't handle complex128; split into real/imag.
		writeOK(map[string]float64{"real": real(v), "imag": imag(v)})

	// --- Scalars: string ---
	case "scalar_string", "scalar_string_empty":
		v, err := decode[string](data)
		if err != nil {
			writeErr(err.Error())
			return
		}
		writeOK(v)

	// --- Scalars: bytes ---
	case "scalar_bytes":
		v, err := decode[[]byte](data)
		if err != nil {
			writeErr(err.Error())
			return
		}
		writeOK(v)

	// --- Structs ---
	case "struct_simple":
		v, err := decode[Point](data)
		if err != nil {
			writeErr(err.Error())
			return
		}
		writeOK(v)

	case "struct_mixed":
		v, err := decode[MixedStruct](data)
		if err != nil {
			writeErr(err.Error())
			return
		}
		writeOK(v)

	case "struct_nested":
		v, err := decode[NestedStruct](data)
		if err != nil {
			writeErr(err.Error())
			return
		}
		writeOK(v)

	case "struct_zero_fields":
		v, err := decode[PartialStruct](data)
		if err != nil {
			writeErr(err.Error())
			return
		}
		writeOK(v)

	// --- Slices ---
	case "slice_int", "slice_empty":
		v, err := decode[[]int](data)
		if err != nil {
			writeErr(err.Error())
			return
		}
		if v == nil {
			v = []int{}
		}
		writeOK(v)

	case "slice_string":
		v, err := decode[[]string](data)
		if err != nil {
			writeErr(err.Error())
			return
		}
		if v == nil {
			v = []string{}
		}
		writeOK(v)

	// --- Arrays ---
	case "array_int":
		v, err := decode[[3]int](data)
		if err != nil {
			writeErr(err.Error())
			return
		}
		writeOK(v)

	// --- Maps ---
	case "map_string_int", "map_empty":
		v, err := decode[map[string]int](data)
		if err != nil {
			writeErr(err.Error())
			return
		}
		if v == nil {
			v = map[string]int{}
		}
		writeOK(v)

	case "map_int_string":
		v, err := decode[map[int]string](data)
		if err != nil {
			writeErr(err.Error())
			return
		}
		// JSON object keys must be strings; convert int keys explicitly.
		out := make(map[string]string, len(v))
		for k, val := range v {
			out[fmt.Sprintf("%d", k)] = val
		}
		writeOK(out)

	// --- Nested composites ---
	case "nested_slice_of_structs":
		v, err := decode[[]Point](data)
		if err != nil {
			writeErr(err.Error())
			return
		}
		if v == nil {
			v = []Point{}
		}
		writeOK(v)

	case "nested_map_of_structs":
		v, err := decode[map[string]Point](data)
		if err != nil {
			writeErr(err.Error())
			return
		}
		if v == nil {
			v = map[string]Point{}
		}
		writeOK(v)

	// --- Interface value ---
	case "interface_value":
		v, err := decode[Container](data)
		if err != nil {
			writeErr(err.Error())
			return
		}
		writeOK(v)

	// --- Streams of interface-holding structs, decoded until EOF ---
	case "container_stream":
		v, err := decodeAll[Container](data)
		if err != nil {
			writeErr(err.Error())
			return
		}
		writeOK(v)

	case "iface_stream":
		v, err := decodeAll[Outer](data)
		if err != nil {
			writeErr(err.Error())
			return
		}
		writeOK(v)

	case "iface_any_stream":
		v, err := decodeAll[interface{}](data)
		if err != nil {
			writeErr(err.Error())
			return
		}
		writeOK(v)

	case "iface_slice_stream":
		v, err := decodeAll[[]interface{}](data)
		if err != nil {
			writeErr(err.Error())
			return
		}
		writeOK(v)

	// --- Slices of interfaces, with each element's Go type ---
	// iface_types_ptr is the same, with *main.Point registered instead of
	// main.Point (see main).
	case "iface_types", "iface_types_ptr":
		v, err := decodeAll[[]interface{}](data)
		if err != nil {
			writeErr(err.Error())
			return
		}
		out := [][]map[string]interface{}{}
		for _, s := range v {
			typed := []map[string]interface{}{}
			for _, e := range s {
				typed = append(typed, map[string]interface{}{"type": fmt.Sprintf("%T", e), "value": e})
			}
			out = append(out, typed)
		}
		writeOK(out)

	// --- Multi-message stream ---
	// Two Point values encoded with a shared Encoder (type def sent once).
	case "multi_message":
		dec := gob.NewDecoder(bytes.NewReader(data))
		var v1, v2 Point
		if err := dec.Decode(&v1); err != nil {
			writeErr(fmt.Sprintf("decode first message: %v", err))
			return
		}
		if err := dec.Decode(&v2); err != nil {
			writeErr(fmt.Sprintf("decode second message: %v", err))
			return
		}
		writeOK([]interface{}{v1, v2})

	// --- BinaryMarshaler: time.Time ---
	case "scalar_time":
		v, err := decode[time.Time](data)
		if err != nil {
			writeErr(err.Error())
			return
		}
		writeOK(map[string]interface{}{
			"unix": v.Unix(),
			"utc":  v.UTC().Format(time.RFC3339),
		})

	// --- BinaryMarshaler: uuid.UUID ---
	case "scalar_uuid":
		v, err := decode[uuid.UUID](data)
		if err != nil {
			writeErr(err.Error())
			return
		}
		writeOK(v.String())

	case "struct_with_uuid":
		v, err := decode[HasUUID](data)
		if err != nil {
			writeErr(err.Error())
			return
		}
		writeOK(map[string]string{"ID": v.ID.String()})

	// --- Recursive types ---
	case "linked_list":
		v, err := decode[Node](data)
		if err != nil {
			writeErr(err.Error())
			return
		}
		writeOK(v)

	case "mutual":
		v, err := decode[A](data)
		if err != nil {
			writeErr(err.Error())
			return
		}
		writeOK(v)

	case "tree":
		v, err := decode[Tree](data)
		if err != nil {
			writeErr(err.Error())
			return
		}
		writeOK(v)

	// --- A map keyed by a struct, as a list of entries ---
	case "map_struct_key":
		v, err := decode[map[Key]string](data)
		if err != nil {
			writeErr(err.Error())
			return
		}
		entries := []map[string]interface{}{}
		for k, val := range v {
			entries = append(entries, map[string]interface{}{"key": k, "value": val})
		}
		writeOK(entries)

	// --- map[any]int, as a list of entries, the nil key first ---
	case "map_any_int":
		v, err := decode[map[interface{}]int](data)
		if err != nil {
			writeErr(err.Error())
			return
		}
		entries := []map[string]interface{}{}
		for k, val := range v {
			entries = append(entries, map[string]interface{}{"key": k, "value": val})
		}
		sort.Slice(entries, func(i, j int) bool {
			ki, kj := entries[i]["key"], entries[j]["key"]
			if ki == nil || kj == nil {
				return ki == nil && kj != nil
			}
			return fmt.Sprint(ki) < fmt.Sprint(kj)
		})
		writeOK(entries)

	// --- Marshaler fields, decoded until EOF ---
	case "event_stream":
		v, err := decodeAll[Event](data)
		if err != nil {
			writeErr(err.Error())
			return
		}
		writeOK(v)

	// --- Array fields: an ArrPtr with A nil, an ArrPtr with A set, an ArrVal ---
	case "array_fields":
		dec := gob.NewDecoder(bytes.NewReader(data))
		var p1, p2 ArrPtr
		var v ArrVal
		for i, dst := range []interface{}{&p1, &p2, &v} {
			if err := dec.Decode(dst); err != nil {
				writeErr(fmt.Sprintf("decode value %d: %v", i, err))
				return
			}
		}
		writeOK([]interface{}{p1, p2, v})

	// --- Types that contain themselves through collections alone ---
	case "slice_cycle":
		v, err := decode[W](data)
		if err != nil {
			writeErr(err.Error())
			return
		}
		writeOK(v)

	case "cycle_fields":
		v, err := decode[Cycles](data)
		if err != nil {
			writeErr(err.Error())
			return
		}
		writeOK(v)

	// An S, an SM and an SA, each a top-level value.
	case "cycle_top_level":
		dec := gob.NewDecoder(bytes.NewReader(data))
		var s S
		var m SM
		var a SA
		for i, dst := range []interface{}{&s, &m, &a} {
			if err := dec.Decode(dst); err != nil {
				writeErr(fmt.Sprintf("decode value %d: %v", i, err))
				return
			}
		}
		writeOK([]interface{}{s, m, a})

	// --- Interface values with their Go types ---
	// Each Box's V, and each top-level interface value, as its %T and value.
	case "box_typed":
		v, err := decodeAll[Box](data)
		if err != nil {
			writeErr(err.Error())
			return
		}
		out := []map[string]interface{}{}
		for _, b := range v {
			out = append(out, typed(b.V))
		}
		writeOK(out)

	case "any_typed":
		v, err := decodeAll[interface{}](data)
		if err != nil {
			writeErr(err.Error())
			return
		}
		out := []map[string]interface{}{}
		for _, x := range v {
			out = append(out, typed(x))
		}
		writeOK(out)

	// A map[any]int's entries, each key with its Go type, sorted by type.
	case "map_any_typed":
		v, err := decode[map[interface{}]int](data)
		if err != nil {
			writeErr(err.Error())
			return
		}
		entries := []map[string]interface{}{}
		for k, val := range v {
			entries = append(entries, map[string]interface{}{"type": fmt.Sprintf("%T", k), "key": k, "value": val})
		}
		sort.Slice(entries, func(i, j int) bool {
			return entries[i]["type"].(string) < entries[j]["type"].(string)
		})
		writeOK(entries)

	// --- Struct types of one name from different packages ---
	case "samename_pair":
		v, err := decodeAll[SamePair](data)
		if err != nil {
			writeErr(err.Error())
			return
		}
		writeOK(v)

	case "samename_fields":
		v, err := decodeAll[SameName](data)
		if err != nil {
			writeErr(err.Error())
			return
		}
		writeOK(v)

	// An a.Point, then a b.Point, each a top-level value.
	case "samename_stream":
		dec := gob.NewDecoder(bytes.NewReader(data))
		var p a.Point
		var q b.Point
		for i, dst := range []interface{}{&p, &q} {
			if err := dec.Decode(dst); err != nil {
				writeErr(fmt.Sprintf("decode value %d: %v", i, err))
				return
			}
		}
		writeOK([]interface{}{p, q})

	// Boxes holding a.Point, b.Point or c.Point values, each V as its %T and value.
	case "samename_iface":
		v, err := decodeAll[Box](data)
		if err != nil {
			writeErr(err.Error())
			return
		}
		out := []map[string]interface{}{}
		for _, b := range v {
			out = append(out, typed(b.V))
		}
		writeOK(out)

	// Twins values, each map as a list of entries sorted by key.
	case "twins":
		v, err := decodeAll[Twins](data)
		if err != nil {
			writeErr(err.Error())
			return
		}
		out := []map[string]interface{}{}
		for _, t := range v {
			entries := []map[string]interface{}{}
			for k, val := range t.M {
				entries = append(entries, map[string]interface{}{"key": k, "value": val})
			}
			sort.Slice(entries, func(i, j int) bool {
				return entries[i]["key"].(a.Point).X < entries[j]["key"].(a.Point).X
			})
			out = append(out, map[string]interface{}{"A": t.A, "C": t.C, "M": entries})
		}
		writeOK(out)

	// A PointMap's entries, sorted by key.
	case "point_map":
		v, err := decode[PointMap](data)
		if err != nil {
			writeErr(err.Error())
			return
		}
		entries := []map[string]interface{}{}
		for k, val := range v.M {
			entries = append(entries, map[string]interface{}{"key": k, "value": val})
		}
		sort.Slice(entries, func(i, j int) bool {
			return entries[i]["key"].(Point).X < entries[j]["key"].(Point).X
		})
		writeOK(entries)

	case "nodes":
		v, err := decode[Nodes](data)
		if err != nil {
			writeErr(err.Error())
			return
		}
		writeOK(v)

	case "wsa":
		v, err := decode[WSA](data)
		if err != nil {
			writeErr(err.Error())
			return
		}
		writeOK(v)

	case "map_string_any":
		v, err := decode[map[string]interface{}](data)
		if err != nil {
			writeErr(err.Error())
			return
		}
		writeOK(v)

	// HasMap values, with whether each map is nil: Go sends an empty map
	// because a receiver writing to a nil one panics.
	case "has_map":
		v, err := decodeAll[HasMap](data)
		if err != nil {
			writeErr(err.Error())
			return
		}
		out := []map[string]interface{}{}
		for _, h := range v {
			out = append(out, map[string]interface{}{"M": h.M, "MNil": h.M == nil, "N": h.N, "NNil": h.N == nil, "X": h.X})
		}
		writeOK(out)

	// --- time.Duration field ---
	case "struct_duration":
		v, err := decode[EventDuration](data)
		if err != nil {
			writeErr(err.Error())
			return
		}
		writeOK(map[string]interface{}{
			"Name":    v.Name,
			"Timeout": int64(v.Timeout),
		})

	default:
		writeErr(fmt.Sprintf("unknown test case: %q", testName))
	}
}

func main() {
	if len(os.Args) < 2 {
		fmt.Fprintln(os.Stderr, "usage: go_verify <test_name>")
		os.Exit(1)
	}

	// Register concrete types that may appear inside interface{} fields. A
	// type registers under one name only: iface_types_ptr expects
	// gob.Register(&Point{}), whose name is "*main.Point".
	if os.Args[1] == "iface_types_ptr" {
		gob.Register(&Point{})
	} else {
		gob.Register(Point{})
	}
	gob.Register(Leaf{})
	gob.Register(Inner{})
	gob.Register(Deep{})
	gob.Register(Bag{})
	// Go registers the basic types and slices of them itself, but not maps,
	// nor slices of anything else.
	gob.Register(map[string]int{})
	gob.Register([]interface{}{})
	// The types the iface_wrap fixtures put in interface values.
	gob.Register(Celsius(0))
	gob.Register(Box{})
	gob.Register(time.Time{})
	gob.Register(map[string]interface{}{})
	gob.Register(S{})
	gob.Register(SM{})
	gob.Register(SA{})
	gob.Register(a.Point{})
	gob.Register(b.Point{})
	gob.Register(c.Point{})

	data, err := io.ReadAll(os.Stdin)
	if err != nil {
		writeErr(fmt.Sprintf("read stdin: %v", err))
		return
	}

	run(os.Args[1], data)
}
