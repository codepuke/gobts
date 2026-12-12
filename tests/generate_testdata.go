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
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"time"

	"github.com/google/uuid"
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

// S contains itself through a slice alone, with no struct in the cycle, so no
// Schema can describe it; W holds one.
type S []S
type W struct{ X S }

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
		time.Date(1850, time.January, 1, 12, 0, 0, 0, time.FixedZone("LMT", -(4*3600 + 56*60 + 2))),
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

	fmt.Println("Done generating test data.")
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
