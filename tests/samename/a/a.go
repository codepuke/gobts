// Package a declares struct types whose names package b declares too, with
// other fields. gob sends a type's bare name, so both arrive as "Point" and
// "Pair": the streams of the samename fixtures and go_verify cases hold two
// distinct types of one name.
package a

// Point has one int field.
type Point struct{ X int }

// Pair has two int fields, X then Y.
type Pair struct{ X, Y int }
