// Package c declares a struct type identical on the wire to a.Point: the
// same name and the same fields. Two such types may share a type ID in a
// gob stream, which Go decodes into either.
package c

// Point has a.Point's name and fields.
type Point struct{ X int }
