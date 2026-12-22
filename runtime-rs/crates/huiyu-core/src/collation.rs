use std::cmp::Ordering;

#[derive(Debug)]
pub enum CollationError {
    InvalidLocale,
    Unavailable,
}

fn normalize_bcp47(locale: &str) -> Result<String, CollationError> {
    let trimmed = locale.trim();
    if trimmed.is_empty() || trimmed.len() > 85 {
        return Err(CollationError::InvalidLocale);
    }
    let mut normalized = String::with_capacity(trimmed.len());
    for (index, subtag) in trimmed.split(['-', '_']).enumerate() {
        if subtag.is_empty() || subtag.len() > 8 || !subtag.bytes().all(|b| b.is_ascii_alphanumeric()) {
            return Err(CollationError::InvalidLocale);
        }
        if index == 0 && (subtag.len() < 2 || !subtag.bytes().all(|b| b.is_ascii_alphabetic())) {
            return Err(CollationError::InvalidLocale);
        }
        if index > 0 {
            normalized.push('-');
        }
        normalized.push_str(subtag);
    }
    Ok(normalized)
}

#[cfg(windows)]
pub struct LocaleCollator {
    locale_wide: Vec<u16>,
}

#[cfg(windows)]
impl LocaleCollator {
    pub fn new(locale: &str) -> Result<Self, CollationError> {
        use windows_sys::Win32::Globalization::IsValidLocaleName;
        let normalized = normalize_bcp47(locale)?;
        let win_locale = if normalized.eq_ignore_ascii_case("und") {
            ""
        } else {
            normalized.as_str()
        };
        let wide: Vec<u16> = win_locale.encode_utf16().chain(std::iter::once(0)).collect();
        // SAFETY: `wide` is NUL-terminated UTF-16 valid for the call duration.
        if unsafe { IsValidLocaleName(wide.as_ptr()) } == 0 {
            return Err(CollationError::Unavailable);
        }
        Ok(Self { locale_wide: wide })
    }

    pub fn compare(&self, left: &str, right: &str) -> Ordering {
        use windows_sys::Win32::Globalization::{
            CSTR_EQUAL, CSTR_GREATER_THAN, CSTR_LESS_THAN, CompareStringEx,
        };
        let l: Vec<u16> = left.encode_utf16().collect();
        let r: Vec<u16> = right.encode_utf16().collect();
        let (Ok(l_len), Ok(r_len)) = (i32::try_from(l.len()), i32::try_from(r.len())) else {
            return left.cmp(right);
        };
        // SAFETY: `locale_wide` is NUL-terminated UTF-16; `l` and `r` lengths match buffers.
        let result = unsafe {
            CompareStringEx(
                self.locale_wide.as_ptr(),
                0,
                l.as_ptr(),
                l_len,
                r.as_ptr(),
                r_len,
                std::ptr::null(),
                std::ptr::null(),
                0,
            )
        };
        match result {
            CSTR_LESS_THAN => Ordering::Less,
            CSTR_EQUAL => Ordering::Equal,
            CSTR_GREATER_THAN => Ordering::Greater,
            _ => left.cmp(right),
        }
    }
}

#[cfg(not(windows))]
pub struct LocaleCollator;

#[cfg(not(windows))]
impl LocaleCollator {
    pub fn new(locale: &str) -> Result<Self, CollationError> {
        let _ = normalize_bcp47(locale)?;
        Ok(Self)
    }

    pub fn compare(&self, left: &str, right: &str) -> Ordering {
        left.to_lowercase().cmp(&right.to_lowercase()).then_with(|| left.cmp(right))
    }
}

/// Node/V8 maps ICU's C/POSIX fallback to en-US. sys-locale already strips
/// the encoding from C.UTF-8; this applies only to the host default, never
/// to an explicit locale persisted in a task ledger.
/// https://github.com/nodejs/node/blob/v24.18.0/deps/v8/src/execution/isolate.cc#L6711
pub fn normalize_system_locale(locale: &str) -> &str {
    if ["C", "POSIX", "en-US-POSIX"]
        .iter()
        .any(|fallback| locale.eq_ignore_ascii_case(fallback))
    {
        "en-US"
    } else {
        locale
    }
}

pub fn system_locale() -> String {
    let locale = sys_locale::get_locale().unwrap_or_else(|| "en-US".into());
    normalize_system_locale(&locale).into()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn collator_validates_locale_and_compares_strings() {
        assert!(LocaleCollator::new("").is_err());
        assert!(LocaleCollator::new("123-bad").is_err());
        let en = LocaleCollator::new("en-US").expect("en-US locale");
        assert_eq!(en.compare("alpha", "beta"), Ordering::Less);
        assert_eq!(en.compare("same", "same"), Ordering::Equal);
        let zh = LocaleCollator::new("zh-CN").expect("zh-CN locale");
        assert_ne!(zh.compare("宁宁", "夏目"), Ordering::Equal);
    }
}
