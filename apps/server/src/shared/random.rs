//! Random identifiers and out-of-band verification codes.

use data_encoding::HEXLOWER;

use crate::domain::ApiError;

/// Formats a random token as lowercase hex for use as an opaque identifier.
///
/// # Errors
///
/// Returns [`ApiError::internal`] when the operating system RNG fails.
pub(crate) fn random_hex(bytes: usize) -> Result<String, ApiError> {
    let mut buf = vec![0_u8; bytes];
    getrandom::getrandom(&mut buf).map_err(|_| ApiError::internal())?;
    Ok(HEXLOWER.encode(&buf))
}

const CODE_RANGE: u32 = 1_000_000;
const SAMPLE_MAX: u32 = u32::MAX - u32::MAX % CODE_RANGE;

pub(crate) fn generate_code() -> Result<String, ApiError> {
    loop {
        let mut bytes = [0_u8; 4];
        getrandom::getrandom(&mut bytes).map_err(|_| ApiError::internal())?;
        let sample = u32::from_ne_bytes(bytes);
        if sample < SAMPLE_MAX {
            return Ok(format!("{:06}", sample % CODE_RANGE));
        }
    }
}
