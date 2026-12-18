//! Stable HTTP wire records. Serving these DTOs never pulls in the syntax-tree generator.
pub mod control;
pub mod media;

/// These endpoint envelopes are only constructed on the success path; errors use ApiError.
#[derive(Clone, Copy)]
pub struct HttpOk;
impl serde::Serialize for HttpOk {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_bool(true)
    }
}
