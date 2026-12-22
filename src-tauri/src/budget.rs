use std::sync::LazyLock;
use tiktoken_rs::{o200k_base, CoreBPE};

const MAX_BYTES: usize = 256 * 1024;
static TOKENIZER: LazyLock<Result<CoreBPE, String>> = LazyLock::new(|| {
    o200k_base().map_err(|_| "Не удалось загрузить встроенный словарь o200k_base.".to_owned())
});

/// Estimate just the supplied text, excluding any framing or other Codex context.
pub fn estimate(text: &str) -> Result<usize, String> {
    if text.len() > MAX_BYTES {
        return Err("Для подсчёта токенов текст не должен превышать 256 КиБ.".into());
    }
    if text.is_empty() {
        return Ok(0);
    }
    // An empty set treats even literal special-token markers as ordinary input.
    // Unlike count_ordinary, count can return a tokenizer error to the caller.
    TOKENIZER
        .as_ref()
        .map_err(Clone::clone)?
        .count(text, &Default::default())
        .map_err(|_| "Не удалось подсчитать токены текста.".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ordinary_o200k_counts_preserve_whitespace_and_literal_markers() {
        for (text, expected) in [
            ("", 0),
            ("\n\n", 1),
            ("hello world", 2),
            ("Привет, мир!", 5),
            ("fn main() {}", 4),
            ("Привет, мир! 🌍\nfn main() {}", 12),
            ("お誕生日おめでとう", 8),
            ("<|endoftext|>", 7),
            ("<|endofprompt|>", 7),
        ] {
            assert_eq!(estimate(text).unwrap(), expected, "{text:?}");
        }
    }

    #[test]
    fn limit_is_inclusive_in_utf8_bytes_and_never_truncates() {
        let mut input = "я.".repeat(MAX_BYTES / 3);
        input.push(' ');
        assert_eq!(input.len(), MAX_BYTES);
        assert!(estimate(&input).unwrap() > 0);
        input.push('!');
        assert!(estimate(&input).is_err());
    }

    #[test]
    fn concurrent_calls_share_the_dictionary() {
        std::thread::scope(|scope| {
            for _ in 0..4 {
                scope.spawn(|| assert_eq!(estimate("Платёж не прошёл").unwrap(), 6));
            }
        });
    }
}
