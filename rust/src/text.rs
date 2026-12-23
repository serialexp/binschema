// ABOUTME: Text in the encodings of a schema: UTF-8, ASCII, Latin-1 and UTF-16
// ABOUTME: Text that an encoding does not have, and bytes that are no text in it, are errors

use crate::{BinSchemaError, BitStreamDecoder, BitStreamEncoder, Endianness, Result};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TextEncoding {
    Utf8,
    Ascii,
    Latin1,
    Utf16(Endianness),
}

impl TextEncoding {
    /// The number of bytes that `text` takes, without encoding it.
    pub fn size_of(self, text: &str) -> usize {
        match self {
            TextEncoding::Utf8 | TextEncoding::Ascii => text.len(),
            TextEncoding::Latin1 => text.chars().count(),
            TextEncoding::Utf16(_) => text.encode_utf16().count() * 2,
        }
    }

    /// What precedes the first zero in `bytes`.
    fn until_zero(self, bytes: &[u8]) -> &[u8] {
        let end = match self {
            TextEncoding::Utf16(_) => bytes.chunks_exact(2).position(|unit| unit == [0, 0]).map(|units| units * 2),
            _ => bytes.iter().position(|&byte| byte == 0),
        };
        &bytes[..end.unwrap_or(bytes.len())]
    }

    /// The text that all of `bytes` stands for.
    fn decode(self, bytes: &[u8]) -> Result<String> {
        match self {
            TextEncoding::Utf8 => match std::str::from_utf8(bytes) {
                Ok(text) => Ok(text.to_owned()),
                Err(_) => Err(BinSchemaError::InvalidUtf8),
            },
            TextEncoding::Ascii => match std::str::from_utf8(bytes) {
                Ok(text) if text.is_ascii() => Ok(text.to_owned()),
                _ => Err(BinSchemaError::InvalidEncoding("a string holds a byte that is not ASCII".to_string())),
            },
            TextEncoding::Latin1 => Ok(bytes.iter().map(|&byte| byte as char).collect()),
            TextEncoding::Utf16(endianness) => {
                if bytes.len() % 2 != 0 {
                    return Err(BinSchemaError::InvalidEncoding(format!(
                        "{} bytes are not a whole number of UTF-16 code units",
                        bytes.len()
                    )));
                }
                let units = bytes.chunks_exact(2).map(|unit| match endianness {
                    Endianness::BigEndian => u16::from_be_bytes([unit[0], unit[1]]),
                    Endianness::LittleEndian => u16::from_le_bytes([unit[0], unit[1]]),
                });
                char::decode_utf16(units)
                    .collect::<std::result::Result<String, _>>()
                    .map_err(|_| BinSchemaError::InvalidEncoding("unpaired surrogate in a UTF-16 string".to_string()))
            }
        }
    }
}

/// Fails if text that is read up to the first zero contains one.
fn check_no_zero(text: &str) -> Result<()> {
    if text.as_bytes().contains(&0) {
        return Err(BinSchemaError::InvalidValue(format!("string {:?} contains a zero, where it would end", text)));
    }
    Ok(())
}

impl BitStreamEncoder {
    /// Writes text without anything that tells where it ends.
    pub fn write_text(&mut self, text: &str, encoding: TextEncoding) -> Result<()> {
        let missing = |encoding: &str| {
            Err(BinSchemaError::InvalidValue(format!("string {:?} has a character that does not exist in {}", text, encoding)))
        };
        match encoding {
            TextEncoding::Ascii if !text.is_ascii() => return missing("ASCII"),
            TextEncoding::Utf8 | TextEncoding::Ascii => self.write_slice(text.as_bytes()),
            TextEncoding::Latin1 => {
                for character in text.chars() {
                    match u8::try_from(character) {
                        Ok(byte) => self.write_uint8(byte),
                        Err(_) => return missing("Latin-1"),
                    }
                }
            }
            TextEncoding::Utf16(endianness) => {
                for unit in text.encode_utf16() {
                    self.write_uint16(unit, endianness);
                }
            }
        }
        Ok(())
    }

    /// Writes text and the zero that ends it.
    pub fn write_terminated_text(&mut self, text: &str, encoding: TextEncoding) -> Result<()> {
        check_no_zero(text)?;
        self.write_text(text, encoding)?;
        if let TextEncoding::Utf16(_) = encoding {
            self.write_uint8(0);
        }
        self.write_uint8(0);
        Ok(())
    }

    /// Writes text that gets `byte_length` bytes, the rest of them zero.
    pub fn write_padded_text(&mut self, text: &str, byte_length: usize, encoding: TextEncoding) -> Result<()> {
        check_no_zero(text)?;
        let size = encoding.size_of(text);
        if size > byte_length {
            return Err(BinSchemaError::InvalidValue(format!(
                "string {:?} takes {} bytes in {:?}, but there are {}",
                text, size, encoding, byte_length
            )));
        }
        self.write_text(text, encoding)?;
        for _ in size..byte_length {
            self.write_uint8(0);
        }
        Ok(())
    }
}

impl BitStreamDecoder<'_> {
    /// Reads text that takes `byte_length` bytes.
    pub fn read_text(&mut self, byte_length: usize, encoding: TextEncoding) -> Result<String> {
        encoding.decode(self.read_bytes_slice(byte_length)?)
    }

    /// Reads text that takes `byte_length` bytes and ends at the first zero, if any.
    /// What follows that is padding, or left over.
    pub fn read_padded_text(&mut self, byte_length: usize, encoding: TextEncoding) -> Result<String> {
        encoding.decode(encoding.until_zero(self.read_bytes_slice(byte_length)?))
    }

    /// Reads text up to the first zero, and skips that.
    pub fn read_terminated_text(&mut self, encoding: TextEncoding) -> Result<String> {
        let mut bytes = Vec::new();
        loop {
            let first = self.read_uint8()?;
            if let TextEncoding::Utf16(_) = encoding {
                let second = self.read_uint8()?;
                if first == 0 && second == 0 {
                    break;
                }
                bytes.extend([first, second]);
            } else if first == 0 {
                break;
            } else {
                bytes.push(first);
            }
        }
        encoding.decode(&bytes)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::BitOrder;

    #[test]
    fn text_has_an_error_code_for_each_way_it_can_be_wrong() {
        let encode = |text: &str, encoding| BitStreamEncoder::new(BitOrder::MsbFirst).write_text(text, encoding).unwrap_err().code();
        let decode = |bytes: &[u8], encoding| {
            BitStreamDecoder::new(bytes, BitOrder::MsbFirst).read_text(bytes.len(), encoding).unwrap_err().code()
        };
        let utf16 = TextEncoding::Utf16(Endianness::LittleEndian);
        assert_eq!(encode("é", TextEncoding::Ascii), "INVALID_VALUE");
        assert_eq!(encode("€", TextEncoding::Latin1), "INVALID_VALUE");
        assert_eq!(decode(&[0xC3], TextEncoding::Utf8), "INVALID_UTF8");
        assert_eq!(decode(&[0xC3], TextEncoding::Ascii), "INVALID_ENCODING");
        assert_eq!(decode(&[0x41, 0, 0x42], utf16), "INVALID_ENCODING");
        assert_eq!(decode(&[0x3D, 0xD8], utf16), "INVALID_ENCODING");
    }

    #[test]
    fn text_can_start_inside_a_byte() {
        let mut encoder = BitStreamEncoder::new(BitOrder::MsbFirst);
        encoder.write_bits(1, 1).unwrap();
        encoder.write_terminated_text("é", TextEncoding::Utf16(Endianness::BigEndian)).unwrap();
        let bytes = encoder.finish();
        let mut decoder = BitStreamDecoder::new(&bytes, BitOrder::MsbFirst);
        assert_eq!(decoder.read_bits(1).unwrap(), 1);
        assert_eq!(decoder.read_terminated_text(TextEncoding::Utf16(Endianness::BigEndian)).unwrap(), "é");
    }
}
