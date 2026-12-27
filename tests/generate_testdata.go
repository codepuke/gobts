// Package main generates gob test fixtures for the gobts test suite.
// Run from the project root with: go -C tests run generate_testdata.go
// (or: cd tests && go run generate_testdata.go). The Go test tooling is its
// own module under tests/, so the repository root is not a Go module and its
// tags are not Go module versions.
package main

import (
	"bytes"
	"encoding/gob"
	"encoding/json"
	"fmt"
	"log"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"time"

	"github.com/google/uuid"

	"gobts/tests/samename/a"
	"gobts/tests/samename/b"
)

// --- Struct types used as test data ---

// Point is a simple two-field struct used in many tests.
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

// Container holds an interface{} field so we can test interface encoding.
type Container struct {
	Name  string
	Value interface{}
}

// HasUUID wraps a uuid.UUID field to test BinaryMarshaler encoding.
type HasUUID struct {
	ID uuid.UUID
}

// Event holds a GobEncoder (time.Time) and a BinaryMarshaler (uuid.UUID), to
// test re-encoding decoded marshaler fields.
type Event struct {
	At time.Time
	ID uuid.UUID
}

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

// Key is first met as a map key, so gob sends its struct type with an empty
// name.
type Key struct{ A, B int }

// Leaf, Inner and Outer reproduce the nested-interface shape: an interface
// whose concrete value holds another interface whose concrete type the stream
// has not defined yet. encoding/gob then writes the inner type definition
// inside the outer interface's value, and Outer.Tail follows the interface in
// a later message than the one the value started in.
type Leaf struct{ X int }
type Inner struct{ J interface{} }
type Outer struct {
	I    interface{}
	Tail string
}

// Deep adds a third level of interface nesting.
type Deep struct{ M interface{} }

// Bag puts interfaces inside a slice and a map, inside an interface.
type Bag struct {
	Items  []interface{}
	ByName map[string]interface{}
}

// S contains itself through a slice alone, with no struct in the cycle; W
// holds one. SM and SA contain themselves through a map and through an array
// of slices, and Cycles holds one of each.
type S []S
type W struct{ X S }
type SM map[string]SM
type SA [2][]SA
type Cycles struct {
	S S
	M SM
	A SA
}

// TimeEvent holds a time.Time through a pointer and as a value. In a process
// that has encoded neither before, gob sends time.Time without its name for
// both fields: the pointer field's unnamed type is cached and reused.
type TimeEvent struct {
	P *time.Time
	A time.Time
}

// Wide300 has 300 int fields, F0 to F299. A slice of all-zero Wide300 values
// is the shared threshold stream for the zero-value budget (see writeFresh).
type Wide300 struct {
	F0, F1, F2, F3, F4, F5, F6, F7, F8, F9                     int
	F10, F11, F12, F13, F14, F15, F16, F17, F18, F19           int
	F20, F21, F22, F23, F24, F25, F26, F27, F28, F29           int
	F30, F31, F32, F33, F34, F35, F36, F37, F38, F39           int
	F40, F41, F42, F43, F44, F45, F46, F47, F48, F49           int
	F50, F51, F52, F53, F54, F55, F56, F57, F58, F59           int
	F60, F61, F62, F63, F64, F65, F66, F67, F68, F69           int
	F70, F71, F72, F73, F74, F75, F76, F77, F78, F79           int
	F80, F81, F82, F83, F84, F85, F86, F87, F88, F89           int
	F90, F91, F92, F93, F94, F95, F96, F97, F98, F99           int
	F100, F101, F102, F103, F104, F105, F106, F107, F108, F109 int
	F110, F111, F112, F113, F114, F115, F116, F117, F118, F119 int
	F120, F121, F122, F123, F124, F125, F126, F127, F128, F129 int
	F130, F131, F132, F133, F134, F135, F136, F137, F138, F139 int
	F140, F141, F142, F143, F144, F145, F146, F147, F148, F149 int
	F150, F151, F152, F153, F154, F155, F156, F157, F158, F159 int
	F160, F161, F162, F163, F164, F165, F166, F167, F168, F169 int
	F170, F171, F172, F173, F174, F175, F176, F177, F178, F179 int
	F180, F181, F182, F183, F184, F185, F186, F187, F188, F189 int
	F190, F191, F192, F193, F194, F195, F196, F197, F198, F199 int
	F200, F201, F202, F203, F204, F205, F206, F207, F208, F209 int
	F210, F211, F212, F213, F214, F215, F216, F217, F218, F219 int
	F220, F221, F222, F223, F224, F225, F226, F227, F228, F229 int
	F230, F231, F232, F233, F234, F235, F236, F237, F238, F239 int
	F240, F241, F242, F243, F244, F245, F246, F247, F248, F249 int
	F250, F251, F252, F253, F254, F255, F256, F257, F258, F259 int
	F260, F261, F262, F263, F264, F265, F266, F267, F268, F269 int
	F270, F271, F272, F273, F274, F275, F276, F277, F278, F279 int
	F280, F281, F282, F283, F284, F285, F286, F287, F288, F289 int
	F290, F291, F292, F293, F294, F295, F296, F297, F298, F299 int
}

// Celsius is a named basic type, registered as "main.Celsius" for interface
// values. Box holds one interface value.
type Celsius float64
type Box struct{ V interface{} }

// ArrPtr holds an array through a pointer, which Go omits when it is nil;
// ArrVal holds one by value, which Go always sends, all-zero included.
type ArrPtr struct {
	A *[3]int
	B int
}
type ArrVal struct {
	A [3]int
	B int
}

// SamePair and SameName hold two struct types of one name from different
// packages, which gob sends under the same bare name ("Pair", "Point").
type SamePair struct {
	A a.Pair
	B b.Pair
}
type SameName struct {
	A a.Point
	B b.Point
}

// HasMap holds two maps: Go sends an empty one (count 0) and omits a nil one.
type HasMap struct {
	M, N map[string]int
	X    int
}

// M is a convenience alias for building JSON sidecar maps.
type M = map[string]interface{}

func main() {
	// Run with -fresh, this program writes one stream to stdout (see genFresh).
	if len(os.Args) == 3 && os.Args[1] == "-fresh" {
		writeFresh(os.Args[2])
		return
	}

	// Register concrete types that may appear inside interface{} fields.
	gob.Register(Point{})
	gob.Register(Leaf{})
	gob.Register(Inner{})
	gob.Register(Deep{})
	gob.Register(Bag{})
	gob.Register(map[string]int{})

	dir := "testdata"
	if info, err := os.Stat(dir); err != nil || !info.IsDir() {
		log.Fatalf("no %s directory here: run from tests/ (go -C tests run generate_testdata.go)", dir)
	}

	// --- Scalar booleans ---

	gen(dir, "scalar_bool_true",
		func(e *gob.Encoder) { must(e.Encode(true)) },
		M{"type": "bool", "value": true})

	gen(dir, "scalar_bool_false",
		func(e *gob.Encoder) { must(e.Encode(false)) },
		M{"type": "bool", "value": false})

	// --- Scalar signed integers ---

	gen(dir, "scalar_int_zero",
		func(e *gob.Encoder) { must(e.Encode(int(0))) },
		M{"type": "int", "value": 0})

	gen(dir, "scalar_int_positive",
		func(e *gob.Encoder) { must(e.Encode(int(42))) },
		M{"type": "int", "value": 42})

	gen(dir, "scalar_int_negative",
		func(e *gob.Encoder) { must(e.Encode(int(-42))) },
		M{"type": "int", "value": -42})

	gen(dir, "scalar_int_large",
		func(e *gob.Encoder) { must(e.Encode(int(1 << 60))) },
		M{"type": "int", "value": int64(1 << 60)})

	// --- Scalar unsigned integers ---

	gen(dir, "scalar_uint",
		func(e *gob.Encoder) { must(e.Encode(uint(42))) },
		M{"type": "uint", "value": uint64(42)})

	gen(dir, "scalar_uint_large",
		func(e *gob.Encoder) { must(e.Encode(uint(1 << 63))) },
		M{"type": "uint", "value": uint64(1 << 63)})

	// --- Scalar floats ---

	gen(dir, "scalar_float",
		func(e *gob.Encoder) { must(e.Encode(float64(3.14159))) },
		M{"type": "float", "value": 3.14159})

	gen(dir, "scalar_float_zero",
		func(e *gob.Encoder) { must(e.Encode(float64(0.0))) },
		M{"type": "float", "value": 0.0})

	gen(dir, "scalar_float_negative",
		func(e *gob.Encoder) { must(e.Encode(float64(-273.15))) },
		M{"type": "float", "value": -273.15})

	// --- Scalar complex ---

	gen(dir, "scalar_complex",
		func(e *gob.Encoder) { must(e.Encode(complex128(1 + 2i))) },
		M{"type": "complex", "value": M{"real": 1.0, "imag": 2.0}})

	// --- Scalar strings ---

	gen(dir, "scalar_string",
		func(e *gob.Encoder) { must(e.Encode("hello, 世界")) },
		M{"type": "string", "value": "hello, 世界"})

	gen(dir, "scalar_string_empty",
		func(e *gob.Encoder) { must(e.Encode("")) },
		M{"type": "string", "value": ""})

	// --- Scalar bytes ---
	// json.Marshal encodes []byte as base64; TypeScript tests must base64-decode.

	gen(dir, "scalar_bytes",
		func(e *gob.Encoder) { must(e.Encode([]byte("hello"))) },
		M{"type": "bytes", "value": []byte("hello")})

	// --- Structs ---

	gen(dir, "struct_simple",
		func(e *gob.Encoder) { must(e.Encode(Point{X: 22, Y: 33})) },
		M{
			"type":     "struct",
			"gob_type": "Point",
			"value":    M{"X": 22, "Y": 33},
			"fields":   M{"X": "int", "Y": "int"},
		})

	gen(dir, "struct_mixed",
		func(e *gob.Encoder) {
			must(e.Encode(MixedStruct{Name: "Alice", Age: 30, Score: 9.5, Active: true}))
		},
		M{
			"type":     "struct",
			"gob_type": "MixedStruct",
			"value":    M{"Name": "Alice", "Age": 30, "Score": 9.5, "Active": true},
			"fields":   M{"Name": "string", "Age": "int", "Score": "float", "Active": "bool"},
		})

	gen(dir, "struct_nested",
		func(e *gob.Encoder) {
			must(e.Encode(NestedStruct{Label: "test", Origin: Point{X: 1, Y: 2}}))
		},
		M{
			"type":     "struct",
			"gob_type": "NestedStruct",
			"value":    M{"Label": "test", "Origin": M{"X": 1, "Y": 2}},
			"fields":   M{"Label": "string", "Origin": "Point"},
		})

	// PartialStruct encoded with Value=0 and Extra=0.0; gob omits zero fields on
	// the wire, so the decoder must supply TypeScript zero values for missing fields.
	gen(dir, "struct_zero_fields",
		func(e *gob.Encoder) {
			must(e.Encode(PartialStruct{Name: "Bob"}))
		},
		M{
			"type":     "struct",
			"gob_type": "PartialStruct",
			"value":    M{"Name": "Bob", "Value": 0, "Extra": 0.0},
			"fields":   M{"Name": "string", "Value": "int", "Extra": "float"},
		})

	// --- Slices ---

	gen(dir, "slice_int",
		func(e *gob.Encoder) { must(e.Encode([]int{1, 2, 3})) },
		M{"type": "slice", "elem_type": "int", "value": []int{1, 2, 3}})

	gen(dir, "slice_string",
		func(e *gob.Encoder) { must(e.Encode([]string{"a", "b", "c"})) },
		M{"type": "slice", "elem_type": "string", "value": []string{"a", "b", "c"}})

	gen(dir, "slice_empty",
		func(e *gob.Encoder) { must(e.Encode([]int{})) },
		M{"type": "slice", "elem_type": "int", "value": []int{}})

	// --- Array ---

	gen(dir, "array_int",
		func(e *gob.Encoder) { must(e.Encode([3]int{10, 20, 30})) },
		M{"type": "array", "elem_type": "int", "value": []int{10, 20, 30}})

	// --- Maps ---

	// A map's entries come out in Go's randomized iteration order, so the
	// two-entry maps are re-encoded until their entries are in key order:
	// otherwise every run would rewrite the fixture.
	genSorted(dir, "map_string_int",
		map[string]int{"one": 1, "two": 2}, []string{"one", "two"},
		M{
			"type":      "map",
			"key_type":  "string",
			"elem_type": "int",
			"value":     map[string]int{"one": 1, "two": 2},
		})

	// map[int]string: JSON object keys are always strings, so the TypeScript test
	// must convert them back to int. The "key_type" field signals this.
	genSorted(dir, "map_int_string",
		map[int]string{1: "one", 2: "two"}, []string{"one", "two"},
		M{
			"type":      "map",
			"key_type":  "int",
			"elem_type": "string",
			"value":     map[string]string{"1": "one", "2": "two"},
		})

	gen(dir, "map_empty",
		func(e *gob.Encoder) { must(e.Encode(map[string]int{})) },
		M{
			"type":      "map",
			"key_type":  "string",
			"elem_type": "int",
			"value":     map[string]int{},
		})

	// --- Nested composites ---

	gen(dir, "nested_slice_of_structs",
		func(e *gob.Encoder) {
			must(e.Encode([]Point{{X: 1, Y: 2}, {X: 3, Y: 4}}))
		},
		M{
			"type":          "slice",
			"elem_type":     "struct",
			"elem_gob_type": "Point",
			"value":         []M{{"X": 1, "Y": 2}, {"X": 3, "Y": 4}},
		})

	gen(dir, "nested_map_of_structs",
		func(e *gob.Encoder) {
			must(e.Encode(map[string]Point{"a": {X: 1, Y: 2}}))
		},
		M{
			"type":          "map",
			"key_type":      "string",
			"elem_type":     "struct",
			"elem_gob_type": "Point",
			"value":         map[string]M{"a": {"X": 1, "Y": 2}},
		})

	// --- Interface value ---
	// Container.Value is interface{}; the concrete value Point must be registered.

	gen(dir, "interface_value",
		func(e *gob.Encoder) {
			must(e.Encode(Container{Name: "test", Value: Point{X: 1, Y: 2}}))
		},
		M{
			"type":     "struct",
			"gob_type": "Container",
			"value": M{
				"Name":  "test",
				"Value": M{"gob_type": "Point", "X": 1, "Y": 2},
			},
			"fields": M{"Name": "string", "Value": "interface"},
		})

	// --- BinaryMarshaler: time.Time ---
	// time.Time implements encoding.BinaryMarshaler; gob encodes it as opaque bytes.

	goTime := time.Date(2009, time.November, 10, 23, 0, 0, 0, time.UTC)
	gen(dir, "scalar_time",
		func(e *gob.Encoder) { must(e.Encode(goTime)) },
		// Gob uses the unqualified type name; "Time" not "time.Time".
		M{"type": "gob_encoded", "gob_type": "Time", "time_unix": goTime.Unix()})

	// --- BinaryMarshaler: uuid.UUID (github.com/google/uuid) ---
	// uuid.UUID implements encoding.BinaryMarshaler (16 raw bytes).
	// The gob type name is the unqualified Go type name: "UUID".

	testUUID := uuid.MustParse("6ba7b810-9dad-11d1-80b4-00c04fd430c8")
	gen(dir, "scalar_uuid",
		func(e *gob.Encoder) { must(e.Encode(testUUID)) },
		M{"type": "gob_encoded", "gob_type": "UUID", "uuid_str": testUUID.String()})

	gen(dir, "struct_with_uuid",
		func(e *gob.Encoder) { must(e.Encode(HasUUID{ID: testUUID})) },
		M{
			"type":     "struct",
			"gob_type": "HasUUID",
			"value":    M{"ID": M{"type": "gob_encoded", "gob_type": "UUID", "uuid_str": testUUID.String()}},
			"fields":   M{"ID": "UUID"},
		})

	// --- Multi-message stream ---
	// Two values encoded with the same Encoder so the type definition is sent
	// only once and reused on the second value.

	genMulti(dir, "multi_message",
		func(e *gob.Encoder) {
			must(e.Encode(Point{X: 1, Y: 2}))
			must(e.Encode(Point{X: 3, Y: 4}))
		},
		[]interface{}{
			M{
				"type":     "struct",
				"gob_type": "Point",
				"value":    M{"X": 1, "Y": 2},
				"fields":   M{"X": "int", "Y": "int"},
			},
			M{
				"type":     "struct",
				"gob_type": "Point",
				"value":    M{"X": 3, "Y": 4},
				"fields":   M{"X": "int", "Y": "int"},
			},
		})

	// --- Nested interfaces ---
	// These streams hold several values each, so the second occurrence of
	// every type (no type definitions left to send) is covered too. The
	// sidecar is the JSON of the Go values themselves.

	genStream(dir, "iface_nested", []interface{}{
		Outer{I: Inner{J: Leaf{X: 1}}, Tail: "a"},
		Outer{I: Inner{J: Leaf{X: 2}}, Tail: "b"},
		Outer{Tail: "c"},
	})

	// Three levels; the third value reuses Inner but meets Deep for the first
	// time one level down, so only Deep's definition is written inline.
	genStream(dir, "iface_nested_3level", []interface{}{
		Outer{I: Inner{J: Inner{J: Leaf{X: 3}}}, Tail: "x"},
		Outer{I: Inner{J: Inner{J: Leaf{X: 4}}}, Tail: "y"},
		Outer{I: Inner{J: Deep{M: Leaf{X: 5}}}, Tail: "z"},
	})

	// Interfaces inside a slice and a map inside an interface, mixing struct,
	// scalar and nil concrete values. One map key keeps the bytes deterministic.
	genStream(dir, "iface_nested_collections", []interface{}{
		Outer{I: Bag{
			Items:  []interface{}{Leaf{X: 1}, Inner{J: Leaf{X: 2}}, nil, "s", 7},
			ByName: map[string]interface{}{"k": Deep{M: Leaf{X: 3}}},
		}, Tail: "c"},
		Outer{I: Bag{
			Items:  []interface{}{Deep{M: Inner{J: Leaf{X: 4}}}},
			ByName: map[string]interface{}{"q": Leaf{X: 5}},
		}, Tail: "d"},
	})

	// Non-struct concrete values: builtin scalars need no definition, a slice
	// and a map type are defined in the interface value.
	genStream(dir, "iface_scalars", []interface{}{
		Outer{I: 42, Tail: "int"},
		Outer{I: "str", Tail: "string"},
		Outer{I: 2.5, Tail: "float"},
		Outer{I: true, Tail: "bool"},
		Outer{I: []int{1, 2}, Tail: "slice"},
		Outer{I: map[string]int{"a": 1}, Tail: "map"},
	})

	// A top-level slice of interfaces: the first element's type definition
	// ends the first message, so the slice's 40 elements span two messages
	// and the count exceeds the bytes left in the first one.
	leaves := make([]interface{}, 40)
	for i := range leaves {
		leaves[i] = Leaf{X: i}
	}
	genStream(dir, "iface_top_level_slice", []interface{}{
		leaves,
		[]interface{}{Inner{J: Leaf{X: 41}}, nil},
	})

	// A top-level interface value: Encode(&v) with v of type interface{}
	// sends the value with the interface type ID 8.
	var topLeaf interface{} = Leaf{X: 5}
	var topInner interface{} = Inner{J: Deep{M: Leaf{X: 6}}}
	genStream(dir, "iface_top_level", []interface{}{&topLeaf, &topInner})

	// Fixtures below are appended in the order they were added: gob numbers
	// types process-wide, so a type first met earlier would renumber the type
	// IDs of every later fixture.

	// --- Marshaler fields: decode, re-encode, and Go reads the same values ---
	// The first event's time is whole milliseconds in UTC, which a Date holds
	// exactly; the second has nanoseconds and a zone offset, which only a
	// GobEncoded keeps.
	genStream(dir, "struct_event", []interface{}{
		Event{At: goTime, ID: testUUID},
		Event{
			At: time.Date(2009, time.November, 10, 23, 0, 0, 123456789, time.FixedZone("", 5*3600+30*60)),
			ID: uuid.MustParse("00112233-4455-6677-8899-aabbccddeeff"),
		},
	})

	// --- time.Time edge cases: version 2, and times no Date can hold ---
	// A zone offset that is not whole minutes (local mean time) makes
	// MarshalBinary write version 2, 16 bytes. Years beyond ±275,000 fit Go's
	// int64 seconds but not a JavaScript Date.
	edgeTimes := []time.Time{
		time.Date(1850, time.January, 1, 12, 0, 0, 0, time.FixedZone("LMT", -(4*3600+56*60+2))),
		time.Date(300000, time.January, 1, 0, 0, 0, 0, time.UTC),
		time.Date(-300000, time.January, 1, 0, 0, 0, 0, time.UTC),
	}
	edgeSidecar := make([]M, len(edgeTimes))
	for i, t := range edgeTimes {
		_, offset := t.Zone()
		edgeSidecar[i] = M{"unix": t.Unix(), "nsec": t.Nanosecond(), "offset_seconds": offset}
	}
	gen(dir, "time_edges",
		func(e *gob.Encoder) {
			for _, t := range edgeTimes {
				must(e.Encode(t))
			}
		},
		M{"type": "time_list", "values": edgeSidecar})

	// A struct type first reached as a map key has no name on the wire.
	gen(dir, "map_struct_key",
		func(e *gob.Encoder) { must(e.Encode(map[Key]string{{A: 1, B: 2}: "x"})) },
		M{"type": "map_struct_key", "entries": []M{{"key": M{"A": 1, "B": 2}, "value": "x"}}})

	// --- Strings that are not valid UTF-8, and a leading byte-order mark ---
	// A Go string holds any bytes. These two keys are distinct in Go but both
	// become "\uFFFD" under U+FFFD replacement. JSON cannot hold them, so the
	// sidecar gives each key's bytes in hex, in wire order.
	genSorted(dir, "map_invalid_utf8",
		map[string]int{"\xff": 1, "\xfe": 2}, []string{"\x01\xfe", "\x01\xff"},
		M{
			"type":    "map_bytes_keys",
			"entries": []M{{"key_hex": "fe", "value": 2}, {"key_hex": "ff", "value": 1}},
		})

	gen(dir, "string_bom",
		func(e *gob.Encoder) { must(e.Encode("\ufeffbom")) },
		M{"type": "string", "value": "\ufeffbom"})

	// --- Recursive types ---
	genStream(dir, "struct_recursive", []interface{}{
		Node{V: 1, Next: &Node{V: 2, Next: &Node{V: 3}}},
		A{Name: "a", B: &B{N: 1, A: &A{Name: "inner"}}},
		Tree{Label: "root", Kids: []Tree{{Label: "x"}, {Label: "y", Kids: []Tree{{Label: "z"}}}}},
	})

	// --- A nil interface as a map key ---
	// Written with the nil key first (count 2, nil, value 1, then the "a"
	// key's interface name).
	genSorted(dir, "map_nil_key",
		map[interface{}]int{nil: 1, "a": 2}, []string{"\x02\x00\x02\x06string"},
		M{"type": "map_nil_key", "entries": []M{{"key": nil, "value": 1}, {"key": "a", "value": 2}}})

	// --- A type that contains itself through a slice alone ---
	genStream(dir, "struct_slice_cycle", []interface{}{
		W{X: S{nil, S{nil}}},
	})

	// --- Structs from interface slots keep the name Go registered ---
	// A []any holding a main.Point: decoded, re-encoded with no registration,
	// and Go reads a main.Point back.
	genStream(dir, "iface_any_point", []interface{}{
		[]interface{}{Point{X: 3, Y: 4}},
	})
	// After gob.Register(&Point{}) the name is "*main.Point". A type
	// registers under one name per process, so this stream comes from a
	// fresh one.
	genFresh(dir, "iface_any_ptr_point", "iface_any_ptr_point",
		M{"type": "stream", "go_name": "*main.Point", "values": []interface{}{[]interface{}{M{"X": 3, "Y": 4}}}})

	// --- Marshaler values Go sends without a type name ---
	genFresh(dir, "time_unnamed", "time_unnamed",
		M{"type": "stream", "values": []interface{}{TimeEvent{P: &goTime, A: goTime}}})

	// --- The zero-value budget's threshold, shared by gobts, pygob and gobdotnet ---
	// The same bytes as pygob's and gobdotnet's fixtures of the same names.
	genFresh(dir, "zero_value_budget_fits", "zero_value_budget_fits",
		M{"type": "zero_value_budget", "elements": wide300Fits, "fields": 300, "decodes": true})
	genFresh(dir, "zero_value_budget_exceeds", "zero_value_budget_exceeds",
		M{"type": "zero_value_budget", "elements": wide300Fits + 1, "fields": 300, "decodes": false})

	// --- Array fields: absent only as a nil pointer ---
	// A nil *[3]int, a pointer to an all-zero array, and an all-zero [3]int.
	genStream(dir, "struct_array_fields", []interface{}{
		ArrPtr{B: 7},
		ArrPtr{A: &[3]int{}, B: 7},
		ArrVal{B: 7},
	})

	// --- Types that contain themselves through collections alone ---
	// In a struct, and at the top level. A nil S or SA element and an empty
	// SM come back from Go as they were, so the round trip check holds.
	cycleS := S{nil, S{nil}}
	cycleM := SM{"a": SM{"b": SM{}}}
	cycleA := SA{nil, []SA{{nil, nil}}}
	genStream(dir, "cycle_fields", []interface{}{Cycles{S: cycleS, M: cycleM, A: cycleA}})
	genStream(dir, "cycle_top_level", []interface{}{cycleS, cycleM, cycleA})

	// --- Interface values that keep their Go type (DecodeOptions.wrapInterfaces) ---
	// A map[any]int whose keys Go keeps apart but a plain decode collapses:
	// int(1) and int64(1) are both 1n. Written int, int64, bool, float64,
	// string, by the names of the keys' types.
	genSorted(dir, "map_any_typed",
		map[interface{}]int{int(1): 1, int64(1): 2, true: 3, float64(1): 4, "a": 5},
		[]string{"\x03int", "\x05int64", "\x04bool", "\x07float64", "\x06string"},
		M{"type": "map_any_typed", "entries": []M{
			{"type": "int", "key": 1, "value": 1},
			{"type": "int64", "key": 1, "value": 2},
			{"type": "bool", "key": true, "value": 3},
			{"type": "float64", "key": 1.0, "value": 4},
			{"type": "string", "key": "a", "value": 5},
		}})
	// Each kind of value in an interface field, and top-level interface
	// values. They register types, so each stream comes from a fresh process.
	// The sidecar gives each interface value's Go type and its JSON, as
	// go_verify's box_typed and any_typed cases print them.
	boxes := ifaceWrapFields()
	boxTyped := make([]M, len(boxes))
	for i, b := range boxes {
		boxTyped[i] = typed(b.(Box).V)
	}
	genFresh(dir, "iface_wrap_fields", "iface_wrap_fields", M{"type": "iface_typed", "values": boxTyped})
	tops := ifaceWrapTopLevel()
	topTyped := make([]M, len(tops))
	for i, v := range tops {
		topTyped[i] = typed(v)
	}
	genFresh(dir, "iface_wrap_top_level", "iface_wrap_top_level", M{"type": "iface_typed", "values": topTyped})

	// --- Struct types of one name from different packages ---
	// gob sends a type's bare name, so a.Pair and b.Pair both arrive as
	// "Pair", and a.Point and b.Point as "Point", each with other fields. A
	// re-encoded stream must keep each type's own ID and definition: in one
	// struct, as top-level values, and in interface values (registered under
	// their full names, so from a fresh process).
	genStream(dir, "samename_pair", []interface{}{SamePair{A: a.Pair{X: 1, Y: 2}, B: b.Pair{Y: 3, X: 4}}})
	genStream(dir, "samename_fields", []interface{}{SameName{A: a.Point{X: 7}, B: b.Point{Name: "seven"}}})
	genStream(dir, "samename_stream", []interface{}{a.Point{X: 7}, b.Point{Name: "seven"}})
	genFresh(dir, "samename_iface", "samename_iface",
		M{"type": "stream", "values": sameNameBoxes()})

	// --- An empty map field, which Go sends, next to a nil one, which it omits ---
	genStream(dir, "struct_empty_map", []interface{}{HasMap{M: map[string]int{}, X: 1}})

	// --- Collections of interfaces whose first element, key or value is nil ---
	// Decoded, they re-encode at the top level with no options. The README's
	// map[any]int{nil: 1, "a": 2} also with the "a" key first (map_nil_key has
	// nil first), so both orders Go may write are fixtures.
	genStream(dir, "slice_any_nil_first", []interface{}{[]interface{}{nil, 1}})
	genStream(dir, "map_string_any_nil", []interface{}{map[string]interface{}{"a": nil}})
	genSorted(dir, "map_nil_key_last",
		map[interface{}]int{nil: 1, "a": 2}, []string{"\x06string", "\x04\x00\x02"},
		M{"type": "map_nil_key", "entries": []M{{"key": "a", "value": 2}, {"key": nil, "value": 1}}})

	// --- Distinct Go map keys that are equal in JavaScript ---
	// Two NaN keys: unequal in Go, so two entries, but one key to a Map.
	nanKeys := map[float64]int{}
	nanKeys[math.NaN()] = 1
	nanKeys[math.NaN()] = 2
	genSorted(dir, "map_nan_keys", nanKeys, []string{"\xf8\x7f\x02", "\xf8\x7f\x04"},
		M{"type": "map_nan_keys", "entries": 2})

	// --- A top-level nil interface: Encode(&x) for a nil x of type any ---
	gen(dir, "iface_nil_top_level",
		func(e *gob.Encoder) {
			var x interface{}
			must(e.Encode(&x))
		},
		M{"type": "stream", "values": []interface{}{nil}})

	fmt.Println("Done generating test data.")
}

// wide300Fits is the most all-zero Wide300 values a top-level slice can hold
// and still decode under the default zero-value budget: 1,048,576 fields,
// plus 64 per byte of every message body (the bytes after each length
// prefix), minus 300 per struct value. A fresh process writes the slice as
// three messages: []Wide300's definition (type ID 65), 13 bytes; Wide300's
// (type ID 64), 2,612 bytes; and the value, N + 6 bytes for N from 256 to
// 65,535 (type ID 2 bytes, singleton delta 1, count 3, one zero byte per
// element). Each element earns 64 and spends 300, so N fits while
//
//	1,048,576 + 64 × (13 + 2,612 + N + 6) - 300 × N >= 0
//	1,048,576 + 168,384 >= 236 × N
//	N <= 1,216,960 / 236 = 5,156.6
//
// so 5,156 decodes and 5,157 does not. pygob and gobdotnet test the same N.
const wide300Fits = 5156

// registerWrapTypes registers the types the iface_wrap fixtures put in
// interface values, under Go's default names ("main.Celsius", "time.Time").
func registerWrapTypes() {
	gob.Register(Celsius(0))
	gob.Register(Point{})
	gob.Register(Box{})
	gob.Register(time.Time{})
	gob.Register(map[string]int{})
	gob.Register(map[string]interface{}{})
	gob.Register([]interface{}{})
	gob.Register(S{})
	gob.Register(SM{})
	gob.Register(SA{})
}

// ifaceWrapFields is a Box for each kind of value an interface field can
// hold: a basic type, a slice, a map, a named basic type, a marshaler, a
// struct, nested interfaces, interfaces in a slice and in a map, the types
// that contain themselves through collections, and nil.
func ifaceWrapFields() []interface{} {
	return []interface{}{
		Box{V: 42},
		Box{V: []int{1, 2}},
		Box{V: map[string]int{"a": 1}},
		Box{V: Celsius(21.5)},
		Box{V: time.Date(2024, time.January, 2, 3, 4, 5, 0, time.UTC)},
		Box{V: Point{X: 3, Y: 4}},
		Box{V: Box{V: Box{V: "deep"}}},
		Box{V: []interface{}{int64(7), "s", nil}},
		Box{V: map[string]interface{}{"k": 2.5}},
		Box{V: S{nil, S{nil}}},
		Box{V: SM{"a": SM{"b": SM{}}}},
		Box{V: SA{nil, []SA{{nil, nil}}}},
		Box{},
	}
}

// ifaceWrapTopLevel are the values of top-level interface values: what
// Encode(&x) writes for x of type any.
func ifaceWrapTopLevel() []interface{} {
	return []interface{}{
		Point{X: 3, Y: 4},
		42,
		Celsius(21.5),
		Box{V: int64(-1)},
		S{nil, S{nil}},
	}
}

// sameNameBoxes are two Boxes holding struct types of one name, a.Point and
// b.Point.
func sameNameBoxes() []interface{} {
	return []interface{}{Box{V: a.Point{X: 7}}, Box{V: b.Point{Name: "seven"}}}
}

// typed is an interface value's Go type and value, for a sidecar.
func typed(v interface{}) M {
	return M{"type": fmt.Sprintf("%T", v), "value": v}
}

// encodeChecked encodes each value with one encoder, as a top-level interface
// value (Encode(&v)) when asInterface is set, and checks that encoding/gob
// decodes each of them back unchanged.
func encodeChecked(values []interface{}, asInterface bool) []byte {
	var buf bytes.Buffer
	enc := gob.NewEncoder(&buf)
	for _, v := range values {
		if asInterface {
			must(enc.Encode(&v))
		} else {
			must(enc.Encode(v))
		}
	}
	dec := gob.NewDecoder(bytes.NewReader(buf.Bytes()))
	for i, v := range values {
		var got reflect.Value
		if asInterface {
			got = reflect.New(reflect.TypeOf((*interface{})(nil)).Elem())
		} else {
			got = reflect.New(reflect.TypeOf(v))
		}
		if err := dec.Decode(got.Interface()); err != nil {
			log.Fatalf("stdlib decode of value %d: %v", i, err)
		}
		if !reflect.DeepEqual(got.Elem().Interface(), v) {
			log.Fatalf("value %d decoded as %#v, want %#v", i, got.Elem().Interface(), v)
		}
	}
	return buf.Bytes()
}

// genFresh writes a fixture whose stream a new process writes: this program,
// run as "-fresh mode" (see writeFresh). gob registers names, assigns type
// IDs and caches type names process-wide, so a stream that depends on them
// comes from a process that has encoded nothing else.
func genFresh(dir, name, mode string, sidecar interface{}) {
	exe, err := os.Executable()
	if err != nil {
		log.Fatalf("%s: %v", name, err)
	}
	cmd := exec.Command(exe, "-fresh", mode)
	cmd.Stderr = os.Stderr
	out, err := cmd.Output()
	if err != nil {
		log.Fatalf("%s: -fresh %s: %v", name, mode, err)
	}
	writeFixture(dir, name, out, sidecar)
}

// writeFresh writes the stream for a -fresh mode to stdout.
func writeFresh(mode string) {
	var buf bytes.Buffer
	enc := gob.NewEncoder(&buf)
	switch mode {
	case "iface_any_ptr_point":
		gob.Register(&Point{})
		must(enc.Encode([]interface{}{&Point{X: 3, Y: 4}}))
	case "time_unnamed":
		t := time.Date(2009, time.November, 10, 23, 0, 0, 0, time.UTC)
		must(enc.Encode(TimeEvent{P: &t, A: t}))
	case "iface_wrap_fields":
		registerWrapTypes()
		buf.Write(encodeChecked(ifaceWrapFields(), false))
	case "iface_wrap_top_level":
		registerWrapTypes()
		buf.Write(encodeChecked(ifaceWrapTopLevel(), true))
	case "samename_iface":
		gob.Register(a.Point{})
		gob.Register(b.Point{})
		buf.Write(encodeChecked(sameNameBoxes(), false))
	case "zero_value_budget_fits":
		must(enc.Encode(make([]Wide300, wide300Fits)))
	case "zero_value_budget_exceeds":
		must(enc.Encode(make([]Wide300, wide300Fits+1)))
	default:
		log.Fatalf("unknown -fresh mode %q", mode)
	}
	if _, err := os.Stdout.Write(buf.Bytes()); err != nil {
		log.Fatal(err)
	}
}

// genStream encodes values with one shared encoder, checks that encoding/gob
// decodes each of them back unchanged, and writes the .gob with a sidecar of
// the form {"type": "stream", "values": [...]}, where values is the JSON
// encoding of the Go values.
func genStream(dir, name string, values []interface{}) {
	var buf bytes.Buffer
	enc := gob.NewEncoder(&buf)
	for _, v := range values {
		must(enc.Encode(v))
	}

	dec := gob.NewDecoder(bytes.NewReader(buf.Bytes()))
	for i, v := range values {
		got := reflect.New(reflect.TypeOf(v))
		if err := dec.Decode(got.Interface()); err != nil {
			log.Fatalf("%s: stdlib decode of value %d: %v", name, i, err)
		}
		if !reflect.DeepEqual(got.Elem().Interface(), v) {
			log.Fatalf("%s: value %d decoded as %#v, want %#v", name, i, got.Elem().Interface(), v)
		}
	}

	gobPath := filepath.Join(dir, name+".gob")
	if err := os.WriteFile(gobPath, buf.Bytes(), 0644); err != nil {
		log.Fatalf("write %s: %v", gobPath, err)
	}
	jsonBytes, err := json.MarshalIndent(M{"type": "stream", "values": values}, "", "  ")
	if err != nil {
		log.Fatalf("marshal json for %s: %v", name, err)
	}
	jsonPath := filepath.Join(dir, name+".json")
	if err := os.WriteFile(jsonPath, jsonBytes, 0644); err != nil {
		log.Fatalf("write %s: %v", jsonPath, err)
	}

	fmt.Printf("  wrote %s (.gob + .json, %d values)\n", name, len(values))
}

// gen encodes a single gob value and writes both the .gob and .json sidecar.
func gen(dir, name string, encode func(*gob.Encoder), sidecar interface{}) {
	var buf bytes.Buffer
	enc := gob.NewEncoder(&buf)
	encode(enc)
	writeFixture(dir, name, buf.Bytes(), sidecar)
}

// genSorted writes the encoding of the map m whose value message holds the
// byte strings inOrder in that order. gob writes map entries in Go's
// randomized iteration order and offers no way to sort them, so m is encoded
// until an attempt comes out in the wanted order, which makes the fixture
// deterministic. inOrder names a byte string unique to each entry (its key,
// or its value), searched for in the value message only, after the type
// definitions.
func genSorted(dir, name string, m interface{}, inOrder []string, sidecar interface{}) {
	for attempt := 0; attempt < 1000; attempt++ {
		var buf bytes.Buffer
		must(gob.NewEncoder(&buf).Encode(m))
		if inOrderIn(lastMessage(buf.Bytes()), inOrder) {
			writeFixture(dir, name, buf.Bytes(), sidecar)
			return
		}
	}
	log.Fatalf("%s: no encoding in key order in 1000 attempts", name)
}

// lastMessage returns the body of the last message of a gob stream.
func lastMessage(stream []byte) []byte {
	var body []byte
	for len(stream) > 0 {
		n, w := gobUint(stream)
		body = stream[w : w+int(n)]
		stream = stream[w+int(n):]
	}
	return body
}

// gobUint decodes the gob unsigned integer at the start of b and returns it
// with the number of bytes it took.
func gobUint(b []byte) (uint64, int) {
	if b[0] < 0x80 {
		return uint64(b[0]), 1
	}
	n := int(-int8(b[0]))
	var v uint64
	for _, c := range b[1 : 1+n] {
		v = v<<8 | uint64(c)
	}
	return v, 1 + n
}

// inOrderIn reports whether each of subs occurs in b, after the one before it.
func inOrderIn(b []byte, subs []string) bool {
	at := 0
	for _, s := range subs {
		i := bytes.Index(b[at:], []byte(s))
		if i < 0 {
			return false
		}
		at += i + len(s)
	}
	return true
}

// writeFixture writes a fixture's .gob bytes and its .json sidecar.
func writeFixture(dir, name string, data []byte, sidecar interface{}) {
	gobPath := filepath.Join(dir, name+".gob")
	if err := os.WriteFile(gobPath, data, 0644); err != nil {
		log.Fatalf("write %s: %v", gobPath, err)
	}

	jsonBytes, err := json.MarshalIndent(sidecar, "", "  ")
	if err != nil {
		log.Fatalf("marshal json for %s: %v", name, err)
	}
	jsonPath := filepath.Join(dir, name+".json")
	if err := os.WriteFile(jsonPath, jsonBytes, 0644); err != nil {
		log.Fatalf("write %s: %v", jsonPath, err)
	}

	fmt.Printf("  wrote %s (.gob + .json)\n", name)
}

// genMulti is like gen but writes multiple gob values with a shared encoder,
// and the JSON sidecar is an array of per-message expected values.
func genMulti(dir, name string, encode func(*gob.Encoder), sidecar interface{}) {
	gen(dir, name, encode, sidecar)
}

func must(err error) {
	if err != nil {
		log.Fatalf("gob encode: %v", err)
	}
}
