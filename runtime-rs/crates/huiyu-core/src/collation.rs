use icu_collator::{Collator, CollatorBorrowed, options::CollatorOptions};
use icu_locale::Locale;
use std::cmp::Ordering;

pub enum CollationError {
    InvalidLocale,
    Unavailable,
}

pub struct LocaleCollator(CollatorBorrowed<'static>);

impl LocaleCollator {
    pub fn new(locale: &str) -> Result<Self, CollationError> {
        let locale: Locale = locale.parse().map_err(|_| CollationError::InvalidLocale)?;
        Collator::try_new(locale.into(), CollatorOptions::default())
            .map(Self)
            .map_err(|_| CollationError::Unavailable)
    }

    pub fn compare(&self, left: &str, right: &str) -> Ordering {
        self.0.compare(left, right)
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
