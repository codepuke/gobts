// Package b declares struct types named as package a's, with other fields.
package b

// Point has a string field, where a.Point has an int.
type Point struct{ Name string }

// Pair has a.Pair's fields in the other order, Y then X.
type Pair struct{ Y, X int }
