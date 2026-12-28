use std::{
    hash::Hasher,
    sync::{atomic::AtomicU64, OnceLock},
};

use hyper::{http::HeaderValue, HeaderMap, Request, Response};

use crate::{helper_layers::function::Inner, SgBody};

/// Generate a `x-request-id` header for the request and response.
pub trait XRequestIdAlgo {
    fn generate() -> HeaderValue;
}
/// The header name for `x-request-id`.
pub const X_REQUEST_ID_HEADER_NAME: &str = "x-request-id";

pub fn is_valid_request_id(value: &HeaderValue) -> bool {
    let Ok(value) = value.to_str() else {
        return false;
    };
    !value.is_empty() && value.len() <= 128 && value.bytes().all(|byte| (0x21..=0x7e).contains(&byte) && !byte.is_ascii_whitespace())
}

pub fn canonical_request_id(headers: &HeaderMap) -> HeaderValue {
    let mut values = headers.get_all(X_REQUEST_ID_HEADER_NAME).iter();
    if let (Some(value), None) = (values.next(), values.next()) {
        if is_valid_request_id(value) {
            return value.clone();
        }
    }
    generate_uuid_v4()
}

pub fn generate_uuid_v4() -> HeaderValue {
    let mut bytes = rand::random::<[u8; 16]>();
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    let value = format!(
        "{:02x}{:02x}{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}{:02x}{:02x}{:02x}{:02x}",
        bytes[0], bytes[1], bytes[2], bytes[3], bytes[4], bytes[5], bytes[6], bytes[7], bytes[8], bytes[9], bytes[10], bytes[11], bytes[12], bytes[13], bytes[14], bytes[15]
    );
    HeaderValue::from_str(&value).expect("generated UUID is a valid header value")
}
/// Add a `x-request-id` header to the request and then response.
///
/// If the request already has a `x-request-id` header, it will be used.
pub async fn x_request_id<A: XRequestIdAlgo>(mut request: Request<SgBody>, inner: Inner) -> Response<SgBody> {
    let id = {
        let mut values = request.headers().get_all(X_REQUEST_ID_HEADER_NAME).iter();
        match (values.next(), values.next()) {
            (Some(value), None) if is_valid_request_id(value) => value.clone(),
            _ => A::generate(),
        }
    };
    request.headers_mut().insert(X_REQUEST_ID_HEADER_NAME, id.clone());
    if let (Some(context), Ok(id)) = (request.extensions().get::<crate::observability::AccessLogContext>(), id.to_str()) {
        context.set_request_id(id);
    }
    let mut resp = inner.call(request).await;
    resp.headers_mut().insert(X_REQUEST_ID_HEADER_NAME, id);
    resp
}
/// # Reference
/// - discord: https://discord.com/developers/docs/reference#snowflakes
/// - instagram: https://instagram-engineering.com/sharding-ids-at-instagram-1cf5a71e5a5c
/// # Bits
/// - 42: timestamp
/// - 10: machine id
/// - 12: increment id
#[derive(Debug, Default, Clone)]
pub struct Snowflake;

impl XRequestIdAlgo for Snowflake {
    fn generate() -> HeaderValue {
        static INC: AtomicU64 = AtomicU64::new(0);
        let ts_id = unsafe { std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_unchecked().as_millis() as u64 } << 22;
        let mach_id = machine_id() << 12;
        let inc = INC.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let id = ts_id | mach_id | inc;
        unsafe { HeaderValue::from_str(&format!("{:016x}", id)).unwrap_unchecked() }
    }
}

fn machine_id() -> u64 {
    static MACHINE_ID: OnceLock<u64> = OnceLock::new();
    *MACHINE_ID.get_or_init(|| {
        let mid = std::env::var("MACHINE_ID");
        let mut hasher = std::hash::DefaultHasher::new();
        if let Ok(mid) = mid {
            if let Ok(mid) = mid.parse::<u64>() {
                mid
            } else {
                hasher.write(mid.as_bytes());
                hasher.finish()
            }
        } else {
            #[cfg(target_os = "linux")]
            {
                // let's try to read system mid
                let mid = std::fs::read_to_string("/var/lib/dbus/machine-id").unwrap_or(rand::random::<u64>().to_string());
                hasher.write(mid.as_bytes());
                hasher.finish()
            }
            #[cfg(not(target_os = "linux"))]
            {
                // let's generate random one
                rand::random::<u64>()
            }
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn canonical_request_id_rejects_missing_duplicate_and_unsafe_values() {
        for request in [
            Request::builder().body(SgBody::empty()).expect("request"),
            Request::builder().header(X_REQUEST_ID_HEADER_NAME, "").body(SgBody::empty()).expect("request"),
            Request::builder().header(X_REQUEST_ID_HEADER_NAME, "bad value").body(SgBody::empty()).expect("request"),
            Request::builder().header(X_REQUEST_ID_HEADER_NAME, "one").header(X_REQUEST_ID_HEADER_NAME, "two").body(SgBody::empty()).expect("request"),
        ] {
            let id = canonical_request_id(request.headers());
            assert!(is_valid_request_id(&id));
            assert_eq!(id.to_str().expect("ascii").len(), 36);
        }

        let request = Request::builder().header(X_REQUEST_ID_HEADER_NAME, "request-123").body(SgBody::empty()).expect("request");
        assert_eq!(canonical_request_id(request.headers()), HeaderValue::from_static("request-123"));
    }
}
