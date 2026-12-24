package runtime

import (
	"math"
	"math/big"
	"testing"
)

// The values around which the widths and the signs change.
var intEdges = []string{
	"-18446744073709551615", "-18446744073709551614", "-9223372036854775809", "-9223372036854775808", "-7", "-2", "-1",
	"0", "1", "2", "7", "4294967296", "9223372036854775807", "9223372036854775808", "18446744073709551614", "18446744073709551615",
}

func intOf(value *big.Int) Int {
	limit := new(big.Int).SetUint64(math.MaxUint64)
	if new(big.Int).Abs(value).Cmp(limit) > 0 {
		return Int{}
	}
	return signed(new(big.Int).Abs(value).Uint64(), value.Sign() < 0)
}

// Every operator on every pair of edges gives what exact arithmetic gives.
func TestIntAgreesWithBigInt(t *testing.T) {
	for _, left := range intEdges {
		for _, right := range intEdges {
			a, _ := new(big.Int).SetString(left, 10)
			b, _ := new(big.Int).SetString(right, 10)
			x, y := intOf(a), intOf(b)
			check := func(operator string, got, want Int) {
				if got != want {
					t.Errorf("%s %s %s = %+v, want %+v", left, operator, right, got, want)
				}
			}
			check("+", x.Add(y), intOf(new(big.Int).Add(a, b)))
			check("-", x.Sub(y), intOf(new(big.Int).Sub(a, b)))
			check("*", x.Mul(y), intOf(new(big.Int).Mul(a, b)))
			if b.Sign() == 0 {
				check("/", x.Div(y), Int{})
				check("%", x.Rem(y), Int{})
			} else {
				check("/", x.Div(y), intOf(new(big.Int).Quo(a, b)))
				check("%", x.Rem(y), intOf(new(big.Int).Rem(a, b)))
			}
			if a.Sign() < 0 || b.Sign() < 0 {
				check("&", x.And(y), Int{})
				check("|", x.Or(y), Int{})
				check("^", x.Xor(y), Int{})
			} else {
				check("&", x.And(y), intOf(new(big.Int).And(a, b)))
				check("|", x.Or(y), intOf(new(big.Int).Or(a, b)))
				check("^", x.Xor(y), intOf(new(big.Int).Xor(a, b)))
			}
			order := a.Cmp(b)
			got := [6]bool{x.Eq(y), x.Ne(y), x.Lt(y), x.Le(y), x.Gt(y), x.Ge(y)}
			want := [6]bool{order == 0, order != 0, order < 0, order <= 0, order > 0, order >= 0}
			if got != want {
				t.Errorf("comparing %s with %s: got %v, want %v", left, right, got, want)
			}
		}
	}
}

func TestIntThatCannotBeEvaluated(t *testing.T) {
	nothing, one := Int{}, IntOf(1)
	for name, got := range map[string]Int{
		"+": one.Add(nothing), "-": one.Sub(nothing), "*": nothing.Mul(one), "/": nothing.Div(one), "%": one.Rem(nothing), "&": nothing.And(one),
	} {
		if got != nothing {
			t.Errorf("1 %s nothing = %+v", name, got)
		}
	}
	for _, pair := range [][2]Int{{nothing, one}, {one, nothing}, {nothing, nothing}} {
		a, b := pair[0], pair[1]
		if a.Eq(b) || a.Ne(b) || a.Lt(b) || a.Le(b) || a.Gt(b) || a.Ge(b) {
			t.Errorf("a comparison of %+v with %+v is true", a, b)
		}
	}
}

func TestIntOfMinimum(t *testing.T) {
	if got := IntOf(math.MinInt64); got != signed(1<<63, true) {
		t.Errorf("got %+v", got)
	}
	if BoolInt(true) != IntOf(1) || BoolInt(false) != UintOf(0) {
		t.Error("a bool is 1 or 0")
	}
}

func TestIntCount(t *testing.T) {
	if count, err := IntOf(3).Count("a"); count != 3 || err != nil {
		t.Errorf("got %d, %v", count, err)
	}
	for _, value := range []Int{{}, IntOf(-1), UintOf(math.MaxUint64)} {
		_, err := value.Count("a - b")
		if failure, ok := err.(*BinSchemaError); !ok || failure.Code != ErrorInvalidValue {
			t.Errorf("%+v: got %v, want %s", value, err, ErrorInvalidValue)
		}
	}
}

func TestIntChecks(t *testing.T) {
	for _, failure := range []error{IntOf(3).CheckCount("a", 3), IntOf(3).CheckSize("a", 24)} {
		if failure != nil {
			t.Error(failure)
		}
	}
	for _, failure := range []error{
		IntOf(3).CheckCount("a", 2), IntOf(-1).CheckCount("a", 0), Int{}.CheckCount("a", 0),
		IntOf(3).CheckSize("a", 25), IntOf(3).CheckSize("a", 16), IntOf(-1).CheckSize("a", 0),
	} {
		if err, ok := failure.(*BinSchemaError); !ok || err.Code != ErrorInvalidValue {
			t.Errorf("got %v, want %s", failure, ErrorInvalidValue)
		}
	}
}
