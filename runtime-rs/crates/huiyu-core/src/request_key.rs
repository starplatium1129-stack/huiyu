pub fn valid_request_key(key: &str) -> bool {
    (1..=160).contains(&key.len())
        && key
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"_-".contains(&c))
}
