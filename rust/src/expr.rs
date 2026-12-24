//! Integers and strings in schema expressions (`conditional`, `when`, `count_expr`), for the
//! ones that the types of the fields cannot compute.
//!
//! A value is exact between -(2^64-1) and 2^64-1, whatever the widths of the fields. `None`
//! is one that cannot be evaluated, like the result of a division by zero, one beyond that
//! range, or a field that is not there. Every operator passes it on, and every comparison
//! with it is false. `packages/binschema/src/schema/expression.ts` says what an expression
//! means.

use crate::{BinSchemaError, Result};

const LIMIT: i128 = u64::MAX as i128;

fn within_limit(value: i128) -> Option<i128> {
    (-LIMIT..=LIMIT).contains(&value).then_some(value)
}

/// The value of an integer or boolean field.
pub fn int(value: impl Into<i128>) -> Option<i128> {
    Some(value.into())
}

pub fn add(a: Option<i128>, b: Option<i128>) -> Option<i128> {
    within_limit(a? + b?)
}

pub fn sub(a: Option<i128>, b: Option<i128>) -> Option<i128> {
    within_limit(a? - b?)
}

pub fn mul(a: Option<i128>, b: Option<i128>) -> Option<i128> {
    a?.checked_mul(b?).and_then(within_limit)
}

/// The quotient, truncated toward zero.
pub fn div(a: Option<i128>, b: Option<i128>) -> Option<i128> {
    a?.checked_div(b?)
}

/// The remainder, which has the sign of `a`.
pub fn rem(a: Option<i128>, b: Option<i128>) -> Option<i128> {
    a?.checked_rem(b?)
}

/// Both values, when they have bits to combine: negative ones do not.
fn bits(a: Option<i128>, b: Option<i128>) -> Option<(i128, i128)> {
    a.zip(b).filter(|&(a, b)| a >= 0 && b >= 0)
}

pub fn and(a: Option<i128>, b: Option<i128>) -> Option<i128> {
    bits(a, b).map(|(a, b)| a & b)
}

pub fn or(a: Option<i128>, b: Option<i128>) -> Option<i128> {
    bits(a, b).map(|(a, b)| a | b)
}

pub fn xor(a: Option<i128>, b: Option<i128>) -> Option<i128> {
    bits(a, b).map(|(a, b)| a ^ b)
}

fn compare<T>(a: Option<T>, b: Option<T>, holds: impl FnOnce(T, T) -> bool) -> bool {
    a.zip(b).map_or(false, |(a, b)| holds(a, b))
}

pub fn eq(a: Option<i128>, b: Option<i128>) -> bool {
    compare(a, b, |a, b| a == b)
}

pub fn ne(a: Option<i128>, b: Option<i128>) -> bool {
    compare(a, b, |a, b| a != b)
}

pub fn lt(a: Option<i128>, b: Option<i128>) -> bool {
    compare(a, b, |a, b| a < b)
}

pub fn le(a: Option<i128>, b: Option<i128>) -> bool {
    compare(a, b, |a, b| a <= b)
}

pub fn gt(a: Option<i128>, b: Option<i128>) -> bool {
    compare(a, b, |a, b| a > b)
}

pub fn ge(a: Option<i128>, b: Option<i128>) -> bool {
    compare(a, b, |a, b| a >= b)
}

pub fn str_eq(a: Option<&str>, b: Option<&str>) -> bool {
    compare(a, b, |a, b| a == b)
}

pub fn str_ne(a: Option<&str>, b: Option<&str>) -> bool {
    compare(a, b, |a, b| a != b)
}

/// The value of the `count_expr` `expression`, or of a field that holds the length of
/// another one, which has to be a count.
pub fn count(value: Option<i128>, expression: &str) -> Result<usize> {
    let value = value.ok_or_else(|| {
        BinSchemaError::InvalidValue(format!("count '{expression}' cannot be evaluated"))
    })?;
    usize::try_from(value)
        .map_err(|_| BinSchemaError::InvalidValue(format!("count '{expression}' is {value}")))
}

/// Refuses a number of items that is not the one that `expression`, with this `value`, states.
pub fn check_count(value: Option<i128>, expression: &str, items: usize) -> Result<()> {
    let stated = count(value, expression)?;
    if stated == items {
        return Ok(());
    }
    Err(BinSchemaError::InvalidValue(format!("'{expression}' is {stated}, but there are {items} items")))
}

/// Refuses a number of bits that is not that of the bytes that `expression`, with this `value`,
/// states.
pub fn check_size(value: Option<i128>, expression: &str, bits: usize) -> Result<()> {
    let stated = count(value, expression)?;
    if bits % 8 == 0 && stated == bits / 8 {
        return Ok(());
    }
    Err(BinSchemaError::InvalidValue(format!("'{expression}' is {stated}, but there are {bits} bits")))
}

#[cfg(test)]
mod tests {
    use super::*;

    const MAX: Option<i128> = Some(LIMIT);

    #[test]
    fn is_exact_up_to_the_limit() {
        assert_eq!(add(int(u64::MAX), int(0u8)), MAX);
        assert_eq!(add(MAX, Some(1)), None);
        assert_eq!(sub(int(0u8), MAX), Some(-LIMIT));
        assert_eq!(sub(int(i64::MIN), MAX), None);
        assert_eq!(mul(Some(1 << 32), Some(1 << 31)), Some(1 << 63));
        assert_eq!(mul(Some(1 << 32), Some(1 << 32)), None);
        assert_eq!(mul(MAX, MAX), None);
        assert_eq!(mul(Some(-LIMIT), MAX), None);
    }

    #[test]
    fn truncates_toward_zero() {
        assert_eq!(div(Some(-7), Some(2)), Some(-3));
        assert_eq!(rem(Some(-7), Some(2)), Some(-1));
        assert_eq!(rem(Some(7), Some(-2)), Some(1));
        assert_eq!(div(Some(1), Some(0)), None);
        assert_eq!(rem(Some(1), Some(0)), None);
    }

    #[test]
    fn combines_bits_of_unsigned_values_only() {
        assert_eq!(and(Some(6), Some(3)), Some(2));
        assert_eq!(or(Some(6), Some(3)), Some(7));
        assert_eq!(xor(MAX, Some(1)), Some(LIMIT - 1));
        assert_eq!(and(Some(-1), Some(1)), None);
        assert_eq!(or(Some(1), Some(-1)), None);
    }

    #[test]
    fn never_compares_a_missing_value() {
        for compare in [eq, ne, lt, le, gt, ge] {
            assert!(!compare(None, Some(1)));
            assert!(!compare(Some(1), None));
            assert!(!compare(None, None));
        }
        assert!(!str_eq(None, None));
        assert!(!str_ne(None, Some("a")));
        assert!(str_ne(Some("b"), Some("a")));
        assert!(lt(Some(-1), MAX) && ge(MAX, MAX) && eq(int(true), Some(1)));
    }

    #[test]
    fn a_count_is_not_negative() {
        assert_eq!(count(Some(3), "n").unwrap(), 3);
        for value in [None, Some(-1)] {
            assert!(matches!(count(value, "n"), Err(BinSchemaError::InvalidValue(_))));
        }
    }

    #[test]
    fn a_stated_length_is_that_of_the_data() {
        assert!(check_count(Some(3), "n", 3).is_ok());
        assert!(check_size(Some(3), "n", 24).is_ok());
        for result in [
            check_count(Some(3), "n", 2),
            check_count(Some(-1), "n", 0),
            check_size(Some(3), "n", 25),
            check_size(Some(3), "n", 16),
            check_size(None, "n", 0),
        ] {
            assert!(matches!(result, Err(BinSchemaError::InvalidValue(_))));
        }
    }
}
