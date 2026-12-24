package runtime

import "math/bits"

// Int is an integer in a schema expression (`conditional`, `when`, `count_expr`), for the
// ones that the types of the fields cannot compute: exact between -(2^64-1) and 2^64-1,
// whatever the widths of the fields.
//
// The zero Int is a value that cannot be evaluated, like the result of a division by zero
// or one beyond that range. Every operator passes it on, and every comparison with it is
// false. packages/binschema/src/schema/expression.ts says what an expression means.
type Int struct {
	magnitude uint64
	negative  bool // never set when magnitude is 0
	valid     bool
}

// UintOf returns an unsigned value as an Int.
func UintOf(value uint64) Int {
	return Int{magnitude: value, valid: true}
}

// IntOf returns a signed value as an Int.
func IntOf(value int64) Int {
	if value < 0 {
		return Int{magnitude: -uint64(value), negative: true, valid: true}
	}
	return Int{magnitude: uint64(value), valid: true}
}

// BoolInt returns 1 for true and 0 for false.
func BoolInt(value bool) Int {
	if value {
		return UintOf(1)
	}
	return UintOf(0)
}

func signed(magnitude uint64, negative bool) Int {
	return Int{magnitude: magnitude, negative: negative && magnitude != 0, valid: true}
}

// Add returns a + b.
func (a Int) Add(b Int) Int {
	if !a.valid || !b.valid {
		return Int{}
	}
	if a.negative == b.negative {
		sum, carry := bits.Add64(a.magnitude, b.magnitude, 0)
		if carry != 0 {
			return Int{}
		}
		return signed(sum, a.negative)
	}
	if a.magnitude >= b.magnitude {
		return signed(a.magnitude-b.magnitude, a.negative)
	}
	return signed(b.magnitude-a.magnitude, b.negative)
}

// Sub returns a - b.
func (a Int) Sub(b Int) Int {
	if !b.valid {
		return Int{}
	}
	return a.Add(signed(b.magnitude, !b.negative))
}

// Mul returns a * b.
func (a Int) Mul(b Int) Int {
	high, low := bits.Mul64(a.magnitude, b.magnitude)
	if !a.valid || !b.valid || high != 0 {
		return Int{}
	}
	return signed(low, a.negative != b.negative)
}

// Div returns a / b, truncated toward zero.
func (a Int) Div(b Int) Int {
	if !a.valid || !b.valid || b.magnitude == 0 {
		return Int{}
	}
	return signed(a.magnitude/b.magnitude, a.negative != b.negative)
}

// Rem returns the remainder of a / b, which has the sign of a.
func (a Int) Rem(b Int) Int {
	if !a.valid || !b.valid || b.magnitude == 0 {
		return Int{}
	}
	return signed(a.magnitude%b.magnitude, a.negative)
}

func areBits(a, b Int) bool {
	return a.valid && b.valid && !a.negative && !b.negative
}

// And returns a & b, for values that are not negative.
func (a Int) And(b Int) Int {
	if !areBits(a, b) {
		return Int{}
	}
	return UintOf(a.magnitude & b.magnitude)
}

// Or returns a | b, for values that are not negative.
func (a Int) Or(b Int) Int {
	if !areBits(a, b) {
		return Int{}
	}
	return UintOf(a.magnitude | b.magnitude)
}

// Xor returns a ^ b, for values that are not negative.
func (a Int) Xor(b Int) Int {
	if !areBits(a, b) {
		return Int{}
	}
	return UintOf(a.magnitude ^ b.magnitude)
}

// isBelow reports whether a < b, for two valid values.
func (a Int) isBelow(b Int) bool {
	if a.negative != b.negative {
		return a.negative
	}
	if a.negative {
		return a.magnitude > b.magnitude
	}
	return a.magnitude < b.magnitude
}

// Eq reports whether a == b.
func (a Int) Eq(b Int) bool { return a.valid && a == b }

// Ne reports whether a != b, which is false when either cannot be evaluated.
func (a Int) Ne(b Int) bool { return a.valid && b.valid && a != b }

// Lt reports whether a < b.
func (a Int) Lt(b Int) bool { return a.valid && b.valid && a.isBelow(b) }

// Le reports whether a <= b.
func (a Int) Le(b Int) bool { return a.valid && b.valid && !b.isBelow(a) }

// Gt reports whether a > b.
func (a Int) Gt(b Int) bool { return b.Lt(a) }

// Ge reports whether a >= b.
func (a Int) Ge(b Int) bool { return b.Le(a) }

// Count returns the value of the count_expr expression, which has to be a count.
func (a Int) Count(expression string) (int, error) {
	if !a.valid {
		return 0, NewErrorf(ErrorInvalidValue, "count '%s' cannot be evaluated", expression)
	}
	if a.negative || a.magnitude > uint64(^uint(0)>>1) {
		sign := ""
		if a.negative {
			sign = "-"
		}
		return 0, NewErrorf(ErrorInvalidValue, "count '%s' is %s%d", expression, sign, a.magnitude)
	}
	return int(a.magnitude), nil
}

// CheckCount refuses a number of items that is not a, the value of the expression that
// states how many there are.
func (a Int) CheckCount(expression string, items int) error {
	stated, err := a.Count(expression)
	if err == nil && stated != items {
		err = NewErrorf(ErrorInvalidValue, "'%s' is %d, but there are %d items", expression, stated, items)
	}
	return err
}

// CheckSize refuses a number of bits that is not that of a bytes, the value of the
// expression that states how many there are.
func (a Int) CheckSize(expression string, bits int) error {
	stated, err := a.Count(expression)
	if err == nil && (bits%8 != 0 || stated != bits/8) {
		err = NewErrorf(ErrorInvalidValue, "'%s' is %d, but there are %d bits", expression, stated, bits)
	}
	return err
}
