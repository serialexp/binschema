//! Codec registry for `compressed` regions.
//!
//! A `compressed` field serializes its inner type to a buffer, runs it through a
//! named codec, and frames the result. Built-in codecs:
//!
//!   - `store`   — identity passthrough (no compression).
//!   - `deflate` — raw DEFLATE (RFC 1951), via flate2.
//!   - `gzip`    — gzip container (RFC 1952), via flate2.
//!
//! The registry is pluggable: register additional codecs (zstd, lz4, snappy, …)
//! with [`register_codec`] before encoding/decoding. Generated code calls
//! [`resolve_codec`] to encode and [`BitStreamDecoder::read_compressed`] to
//! decode; an unknown name returns an error so the failure is loud rather than
//! silently producing wrong bytes.

use crate::{BinSchemaError, BitStreamDecoder, Result};
use std::collections::HashMap;
use std::io::Read;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

/// A codec transforms a byte buffer in both directions.
pub trait Codec: Send + Sync {
    /// Transform the inner-encoded bytes into the wire representation.
    fn compress(&self, data: &[u8]) -> Result<Vec<u8>>;
    /// Reverse [`compress`](Codec::compress). `expected_size` is the size the
    /// input declares for the output. It is within the limit of
    /// [`set_max_decompressed_size`], but the data may still expand to something
    /// else entirely: an implementation should stop once it has produced more
    /// than `expected_size` bytes. Whatever it returns is checked against the
    /// declared size.
    fn decompress(&self, data: &[u8], expected_size: usize) -> Result<Vec<u8>>;
}

/// DEFLATE's best ratio: 258 bytes from a one-bit length and a one-bit distance
/// code.
const MAX_DEFLATE_RATIO: usize = 1032;

/// Reads exactly `expected_size` bytes and the end of the stream, which is also
/// what makes a decompressor verify its trailer. `compressed` is the size of the
/// whole input: DEFLATE cannot expand it beyond a fixed ratio, which keeps the
/// output buffer proportional to it.
fn read_exact_size(reader: impl Read, compressed: usize, expected_size: usize) -> Result<Vec<u8>> {
    let mismatch = |actual: &str| {
        BinSchemaError::InvalidEncoding(format!("decompressed size mismatch: expected {}, got {}", expected_size, actual))
    };
    if expected_size > compressed.saturating_mul(MAX_DEFLATE_RATIO) {
        return Err(mismatch("less"));
    }
    let mut out = Vec::with_capacity(expected_size);
    // One byte more than declared is enough to tell that there is too much.
    reader
        .take((expected_size as u64).saturating_add(1))
        .read_to_end(&mut out)
        .map_err(|err| BinSchemaError::InvalidEncoding(format!("cannot decompress: {}", err)))?;
    if out.len() > expected_size {
        return Err(mismatch("more"));
    }
    if out.len() < expected_size {
        return Err(mismatch(&out.len().to_string()));
    }
    Ok(out)
}

struct StoreCodec;

impl Codec for StoreCodec {
    fn compress(&self, data: &[u8]) -> Result<Vec<u8>> {
        Ok(data.to_vec())
    }
    fn decompress(&self, data: &[u8], _expected_size: usize) -> Result<Vec<u8>> {
        Ok(data.to_vec())
    }
}

struct DeflateCodec;

impl Codec for DeflateCodec {
    fn compress(&self, data: &[u8]) -> Result<Vec<u8>> {
        use flate2::write::DeflateEncoder;
        use flate2::Compression;
        use std::io::Write;
        let mut e = DeflateEncoder::new(Vec::new(), Compression::default());
        e.write_all(data)
            .map_err(|err| BinSchemaError::InvalidEncoding(format!("deflate compress: {}", err)))?;
        e.finish()
            .map_err(|err| BinSchemaError::InvalidEncoding(format!("deflate compress: {}", err)))
    }
    fn decompress(&self, data: &[u8], expected_size: usize) -> Result<Vec<u8>> {
        // The region is one stream and nothing else, in every runtime.
        let mut decoder = flate2::bufread::DeflateDecoder::new(data);
        let out = read_exact_size(&mut decoder, data.len(), expected_size)?;
        let rest = decoder.into_inner().len();
        if rest > 0 {
            return Err(BinSchemaError::InvalidEncoding(format!("{} bytes after the DEFLATE stream", rest)));
        }
        Ok(out)
    }
}

struct GzipCodec;

impl Codec for GzipCodec {
    fn compress(&self, data: &[u8]) -> Result<Vec<u8>> {
        use flate2::write::GzEncoder;
        use flate2::Compression;
        use std::io::Write;
        let mut e = GzEncoder::new(Vec::new(), Compression::default());
        e.write_all(data)
            .map_err(|err| BinSchemaError::InvalidEncoding(format!("gzip compress: {}", err)))?;
        e.finish()
            .map_err(|err| BinSchemaError::InvalidEncoding(format!("gzip compress: {}", err)))
    }
    fn decompress(&self, data: &[u8], expected_size: usize) -> Result<Vec<u8>> {
        // The region is one gzip member and nothing else, in every runtime.
        let mut decoder = flate2::bufread::GzDecoder::new(data);
        let out = read_exact_size(&mut decoder, data.len(), expected_size)?;
        let rest = decoder.into_inner().len();
        if rest > 0 {
            return Err(BinSchemaError::InvalidEncoding(format!("{} bytes after the gzip member", rest)));
        }
        Ok(out)
    }
}

fn registry() -> &'static Mutex<HashMap<String, Arc<dyn Codec>>> {
    static REG: OnceLock<Mutex<HashMap<String, Arc<dyn Codec>>>> = OnceLock::new();
    REG.get_or_init(|| {
        let mut m: HashMap<String, Arc<dyn Codec>> = HashMap::new();
        m.insert("store".to_string(), Arc::new(StoreCodec));
        m.insert("deflate".to_string(), Arc::new(DeflateCodec));
        m.insert("gzip".to_string(), Arc::new(GzipCodec));
        Mutex::new(m)
    })
}

/// Register (or override) a codec by name. Use for codecs that aren't built in
/// (e.g. zstd/lz4/snappy) by wrapping the library of your choice.
pub fn register_codec(name: &str, codec: Arc<dyn Codec>) {
    let replaced = registry().lock().unwrap().insert(name.to_string(), codec);
    // Dropped after the lock is released: a codec's `Drop` may use the registry.
    drop(replaced);
}

/// Resolve a codec by name. Returns an error if the name isn't a built-in and
/// hasn't been registered.
pub fn resolve_codec(name: &str) -> Result<Arc<dyn Codec>> {
    registry()
        .lock()
        .unwrap()
        .get(name)
        .cloned()
        .ok_or_else(|| {
            BinSchemaError::InvalidEncoding(format!(
                "no codec registered for '{}' (built-in: store, deflate, gzip)",
                name
            ))
        })
}

/// The limit that applies until [`set_max_decompressed_size`] is called: 256 MiB.
pub const DEFAULT_MAX_DECOMPRESSED_SIZE: u64 = 256 << 20;

static MAX_DECOMPRESSED_SIZE: AtomicU64 = AtomicU64::new(DEFAULT_MAX_DECOMPRESSED_SIZE);

/// Set how many bytes the `compressed` regions of one decode may expand to in
/// all, nested regions included. Applies to every decode from now on. A region
/// that would exceed the limit fails with `InvalidValue` before anything is
/// decompressed.
pub fn set_max_decompressed_size(bytes: u64) {
    MAX_DECOMPRESSED_SIZE.store(bytes, Ordering::Relaxed);
}

impl BitStreamDecoder<'_> {
    /// Read the `compressed_length` bytes of a region and expand them to exactly
    /// `uncompressed_size` bytes. Both sizes come from the input.
    pub fn read_compressed(&mut self, codec: &str, uncompressed_size: u64, compressed_length: u64) -> Result<Vec<u8>> {
        self.read_compressed_within(codec, uncompressed_size, compressed_length, MAX_DECOMPRESSED_SIZE.load(Ordering::Relaxed))
    }

    fn read_compressed_within(&mut self, codec: &str, uncompressed_size: u64, compressed_length: u64, limit: u64) -> Result<Vec<u8>> {
        self.charge_decompressed(uncompressed_size, limit)?;
        let expected_size = usize::try_from(uncompressed_size)
            .map_err(|_| BinSchemaError::InvalidValue(format!("decompressed size {} is too large", uncompressed_size)))?;
        let compressed = self.read_bytes_slice(usize::try_from(compressed_length).unwrap_or(usize::MAX))?;
        let out = resolve_codec(codec)?.decompress(compressed, expected_size)?;
        if out.len() != expected_size {
            return Err(BinSchemaError::InvalidEncoding(format!(
                "decompressed size mismatch: expected {}, got {}",
                expected_size,
                out.len()
            )));
        }
        Ok(out)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::BitOrder;

    // The limit is process-wide and tests run in parallel, so these pass their
    // own limit rather than change it.

    #[test]
    fn declared_size_must_match() {
        let data = b"binschema ".repeat(1000);
        for name in ["store", "deflate", "gzip"] {
            let wire = resolve_codec(name).unwrap().compress(&data).unwrap();
            let read = |size: usize| BitStreamDecoder::new(&wire, BitOrder::MsbFirst).read_compressed(name, size as u64, wire.len() as u64);
            assert_eq!(read(data.len()).unwrap(), data, "{}", name);
            for size in [0, data.len() - 1, data.len() + 1, 200 << 20] {
                assert!(matches!(read(size), Err(BinSchemaError::InvalidEncoding(_))), "{} {}", name, size);
            }
            assert!(matches!(read(usize::MAX), Err(BinSchemaError::InvalidValue(_))), "{}", name);
        }
    }

    #[test]
    fn limit_covers_the_whole_decode() {
        let bytes = [0u8; 64];
        let mut decoder = BitStreamDecoder::new(&bytes, BitOrder::MsbFirst);
        decoder.read_compressed_within("store", 6, 6, 10).unwrap();
        // A region of its own continues the count, and hands it back.
        let mut region = decoder.enter_region(&bytes, BitOrder::MsbFirst);
        region.read_compressed_within("store", 4, 4, 10).unwrap();
        decoder.leave_region(&region);
        decoder.read_compressed_within("store", 0, 0, 10).unwrap();
        assert!(matches!(decoder.read_compressed_within("store", 1, 1, 10), Err(BinSchemaError::InvalidValue(_))));
    }

    /// A stream that never ends, and fails when read past `left` bytes.
    struct Endless {
        left: usize,
    }

    impl Read for Endless {
        fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
            assert!(buf.len() <= self.left, "read more than the declared size and one byte");
            self.left -= buf.len();
            Ok(buf.len())
        }
    }

    #[test]
    fn stops_reading_after_the_declared_size() {
        assert!(matches!(read_exact_size(Endless { left: 1001 }, 1000, 1000), Err(BinSchemaError::InvalidEncoding(_))));
    }

    /// A codec that uses the registry when it is dropped.
    struct RegistersOnDrop;

    impl Codec for RegistersOnDrop {
        fn compress(&self, data: &[u8]) -> Result<Vec<u8>> {
            Ok(data.to_vec())
        }
        fn decompress(&self, data: &[u8], _expected_size: usize) -> Result<Vec<u8>> {
            Ok(data.to_vec())
        }
    }

    impl Drop for RegistersOnDrop {
        fn drop(&mut self) {
            register_codec("dropped-test", Arc::new(StoreCodec));
        }
    }

    #[test]
    fn replaced_codec_may_use_the_registry_when_dropped() {
        register_codec("replaced-test", Arc::new(RegistersOnDrop));
        register_codec("replaced-test", Arc::new(StoreCodec));
        assert!(resolve_codec("dropped-test").is_ok());
    }

    #[test]
    fn gzip_region_is_one_complete_member() {
        let codec = resolve_codec("gzip").unwrap();
        let wire = codec.compress(b"payload").unwrap();
        assert!(codec.decompress(&[wire.clone(), wire.clone()].concat(), 7).is_err());
        assert!(codec.decompress(&[wire.clone(), vec![0]].concat(), 7).is_err());
        assert!(codec.decompress(&wire[..wire.len() - 4], 7).is_err());
    }
}
