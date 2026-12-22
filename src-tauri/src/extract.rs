//! Extract short, attributed snippets from a single, already filtered report.
//! Nothing in `reported` is execution evidence. Never infer a successful check.
use regex::Regex;
use serde_json::{json, Value};
use std::sync::LazyLock;

macro_rules! re {
    ($pattern:literal) => {{
        static RE: LazyLock<Regex> = LazyLock::new(|| Regex::new($pattern).unwrap());
        &*RE
    }};
}

#[derive(Clone, Copy, PartialEq)]
enum Section {
    Plain,
    Summary,
    Decision,
    Reason,
    Cause,
    Checks,
    Ignore,
}

fn label(line: &str) -> (Section, &str) {
    use Section::*;
    let Some(c) = re!(r"(?ix)^
        (?:
        (итог(?:и)?|результат(?:ы)?|кратко|вывод|summary|results?|outcome|tl;dr)
       |((?:принят(?:ое|ые)\s+)?решени[ея]|decisions?)
       |(почему|обоснование|причина|reason|rationale|why)
       |(причины|reasons|первопричина|причина\s+(?:ошибки|сбоя|проблемы)|root\s+cause)
       |(проверк[аи]|тесты|тестирование|checks?|tests?|testing|verification|validation)
       |(пример(?:ы)?|план|инструкции|как\s+проверить|следующие\s+шаги|examples?|instructions|how\s+to\s+test|next\s+steps|todo|plan)
        )\s*(?:[:—–]|-\s+|$)\s*").captures(line) else {
        return (Plain, line);
    };
    let kind = [Summary, Decision, Reason, Cause, Checks, Ignore]
        .into_iter()
        .enumerate()
        .find(|(i, _)| c.get(i + 1).is_some())
        .unwrap()
        .1;
    (kind, &line[c[0].len()..])
}

fn chosen(s: &str) -> bool {
    if re!(r"(?i)^(?:(?:мы|я)\s+)?решил[аи]?\s+(?:проблему|задачу|вопрос)\b").is_match(s)
    {
        return false;
    }
    re!(r"(?ix)^(?:
        (?:(?:мы|я)\s+)?(?:решил[аи]?|выбрал[аи]?|решено|принято\s+решение|
          остановил(?:ись|ся|ась)\s+на|отказал(?:ись|ся|ась)\s+от|
          переш(?:ли|ёл|ел|ла)\s+на|заменил[аи]?\s+.{1,100}\s+на)|
        вместо\s+.{1,80}\s+(?:теперь\s+)?(?:используем|выбрали|применяем)|
        (?:(?:we|i)\s+)?(?:decided|chose|opted\s+for|settled\s+on|agreed\s+to|switched\s+to)
    )\b").is_match(s)
        || (re!(r"(?i)^(?:(?:мы|я|i|we)\s+)?(?:используем|использовал[аи]?|оставил[аи]?|вынес(?:ла|ли)?|сохранил[аи]?|used|kept|moved)\b").is_match(s)
            && !split_reason(s).1.is_empty())
}

fn check(s: &str, section: Section) -> bool {
    // Both an object and a stated outcome are needed for a bare command or test name.
    let subject = section == Section::Checks || re!(r"(?i)\b(?:тест\w*|проверк\w*|сборк\w*|линт\w*|tests?|checks?|builds?|lint|pytest|clippy|typecheck|e2e|ci)\b").is_match(s);
    let direct = re!(r"(?i)^(?:(?:мы|я)\s+)?(?:не\s+)?(?:проверил[аи]?|протестировал[аи]?|прогнал[аи]?|проверено)\b|^(?:(?:we|i)\s+)?(?:verified|tested|checked|did not (?:check|test|verify))\b").is_match(s);
    direct || (subject && re!(r"(?ix)\b(?:
        прош(?:ли|ла|ёл|ел|ло)|прох(?:одит|одят)|упал[аои]?|пада(?:ет|ют)|выполнен[аоы]?|запущен[аоы]?|
        (?:запускал|выполнял|проводил|провалил)[аи]?(?:сь|ся)?|запустил[аи]?|проверял[аи]?|не\s+удалось|пропущен[аоы]?|без\s+ошибок|
        успешно|успешн[аоы]?|зел[её]ные|ок|ok|passed|failed|skipped|ignored|ran|verified|succeeded|
        not\s+(?:run|executed|tested|performed)|didn['’]t\s+run|could(?:n['’]t|\s+not)\s+run|
        no\s+tests\s+(?:were\s+)?run|\d+/\d+
    )\b").is_match(s))
}

fn instruction(s: &str) -> bool {
    s.ends_with('?') || re!(r"(?ix)^(?:
        если|возможно|например|предлагаю|рекомендую|предлагается|планирую|нужно|следует|надо|необходимо|можно|
        (?:не\s+)?(?:запусти(?:те)?|проверь(?:те)?|выполни(?:те)?|добавь(?:те)?|используй(?:те)?)|
        if|please|for\s+example|consider|run|try|execute|check\s+that|make\s+sure|(?:you|we)\s+(?:should|could|must|need)
    )\b").is_match(s)
}

fn split_reason(s: &str) -> (&str, &str) {
    let Some(c) = re!(r"(?i)\s+(?:(потому что|так как|поскольку|т\.\s*к\.|because|since)|чтобы|из-за|due to|so that|in order to)\s+").captures(s) else {
        return (s, "");
    };
    let m = c.get(0).unwrap();
    let text = s[..m.start()].trim_end_matches([' ', ',', ';', '—', ':']);
    let reason = s[m.start()..].trim();
    if text.is_empty()
        || re!(r"(?i)\b(?:не|not)$").is_match(text)
        || re!(r"(?i)^since\s+\d").is_match(reason)
    {
        return (s, "");
    }
    // Keep prepositions and purpose clauses: "чтобы не ..." is not an assertion.
    (
        text,
        if c.get(1).is_some() {
            &s[m.end()..]
        } else {
            reason
        },
    )
}

fn short(s: &str, limit: usize) -> String {
    if s.chars().nth(limit).is_none() {
        return s.into();
    }
    let mut result: String = s.chars().take(limit - 1).collect();
    if let Some(i) = result.rfind(' ').filter(|i| *i > result.len() * 3 / 4) {
        result.truncate(i);
    }
    result.push('…');
    result
}

fn push_unique(list: &mut Vec<String>, s: &str) {
    if list.len() < 3 {
        let value = short(s, 220);
        if !list.contains(&value) {
            list.push(value);
        }
    }
}

#[derive(Default)]
struct Report {
    summary: String,
    priority: u8,
    decisions: Vec<Value>,
    pending: bool,
    reasons: Vec<String>,
    reported: Vec<String>,
}

impl Report {
    fn add(&mut self, line: &str, section: Section) {
        use Section::*;
        let adjacent = std::mem::take(&mut self.pending);
        let (kind, s) = label(line);
        if s.is_empty() || kind == Ignore || instruction(s) {
            return;
        }
        let reported = check(line, if kind == Plain { section } else { kind });
        let kind = if kind != Plain {
            kind
        } else if re!(r"(?i)^(?:потому что|так как|because)\s+").is_match(s) {
            Reason
        } else if reported && section != Summary {
            Checks
        } else {
            section
        };
        if !reported
            && re!(r"(?i)^(?:cargo|npm|pnpm|yarn|pytest|npx|git|python3?|node|bash)\s+").is_match(s)
        {
            return;
        }
        let decision = kind == Decision || chosen(s);
        let priority = if kind == Summary {
            4
        } else if re!(r"(?i)^(?:исправил[аи]?|исправлено|реализовал[аи]?|реализовано|изменил[аи]?|добавил[аи]?|устранил[аи]?|проблема|ошибка|fixed|implemented|added|updated|resolved)\b").is_match(s) {
            3
        } else if decision { 2 } else { 1 };
        if priority > self.priority {
            self.summary = short(if kind == Summary { s } else { line }, 300);
            self.priority = priority;
        }
        if matches!(kind, Reason | Cause) {
            if kind == Reason && adjacent {
                self.decisions.last_mut().unwrap()["reason"] = json!(short(s, 220));
            } else {
                push_unique(&mut self.reasons, s);
            }
        } else if decision {
            let (text, reason) = split_reason(s);
            let entry = json!({"text":short(text, 220), "reason":short(reason, 220)});
            if self.decisions.len() < 4 && !self.decisions.contains(&entry) {
                self.decisions.push(entry);
                self.pending = reason.is_empty();
            }
        } else if reported {
            push_unique(&mut self.reported, line);
        }
    }
}

pub(super) fn extract(body: &str) -> Value {
    let mut result = Report::default();
    let mut section = Section::Plain;
    let mut fence = None;
    for raw in body.lines() {
        let s = raw.trim();
        if let Some(end) = fence {
            if s.starts_with(end) {
                fence = None;
            }
            continue;
        }
        if s.starts_with("```") || s.starts_with("~~~") {
            fence = Some(&s[..3]);
            result.pending = false;
            continue;
        }
        if s.is_empty() {
            continue;
        }
        if s.starts_with(['>', '$', '<', '|'])
            || s.starts_with("//")
            || s.starts_with("~~")
            || raw.starts_with('\t')
            || raw.starts_with("    ")
        {
            result.pending = false;
            continue;
        }
        let item = re!(r"^(?:#{1,6}|[-+*•]|\d+[.)])\s+").replace(s, "");
        if item.starts_with("[ ]")
            || re!(r"(?i)^(?:echo|print|println|printf|console\.log)\b").is_match(&item)
            || (item.starts_with('`') && item.ends_with('`') && item.matches('`').count() == 2)
        {
            result.pending = false;
            continue;
        }
        let plain = re!(r"\[([^\]]+)\]\([^)]*\)").replace_all(&item, "$1");
        let plain = plain.replace("**", "").replace("__", "").replace('`', "");
        let plain = plain.trim_matches('*').trim();
        let (heading, rest) = label(plain);
        if section == Section::Ignore && !s.starts_with('#') && !rest.is_empty() {
            continue;
        }
        if heading != Section::Plain && rest.is_empty() {
            section = heading;
            result.pending &= heading == Section::Reason;
            continue;
        }
        if s.starts_with('#') || heading != Section::Plain {
            section = Section::Plain;
            if s.starts_with('#') && heading == Section::Plain {
                result.pending = false;
                continue;
            }
        }
        // Keep caveats together. Split a paragraph only where a new claim starts.
        let mut start = 0;
        for boundary in re!(r"[.!?]\s+").find_iter(plain) {
            let next = &plain[boundary.end()..];
            if label(next).0 != Section::Plain || chosen(next)
                || re!(r"(?i)^(?:проверил[аи]?|(?:не )?запускал[аи]?|тесты|сборка|tests?|(?:we |i )?(?:ran|verified|checked|tested)|потому что|because)\b").is_match(next) {
                result.add(plain[start..boundary.end()].trim(), section);
                start = boundary.end();
            }
        }
        result.add(&plain[start..], section);
    }
    json!({"summary":result.summary,"decisions":result.decisions,
        "reasons":result.reasons,"reported":result.reported})
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn recognizes_a_stated_tradeoff_but_not_an_unexplained_action() {
        let report=extract("Используем локальную очередь, чтобы пережить обрыв соединения.\nВместо reserveOrder теперь используем claimPayment.\nСохранил отчёт.");
        assert_eq!(
            report["decisions"],
            json!([
                {"text":"Используем локальную очередь","reason":"чтобы пережить обрыв соединения."},
                {"text":"Вместо reserveOrder теперь используем claimPayment.","reason":""}
            ])
        );
    }

    #[test]
    fn summary_and_decisions_preserve_negation_purpose_and_caveats() {
        let report = extract(
            "Ниже подробности.\n## Итог\nИсправил [возврат](https://example.test/1), но только локально.\n\
            ### Принятые решения\n1. Решили не менять API, потому что старые клиенты не готовы.\n\
            2. Выбрали `SQLite`, чтобы не подключаться к сети.\n\
            3. Оставить очередь. **Причина:** запросы нельзя терять.\n\
            **Причина сбоя:** истёк таймаут.\n\
            **Проверки**\n- `cargo test` — 12 passed, 1 ignored.\n- Сборка не прошла.\n- E2E не запускал — нет браузера."
        );
        assert_eq!(report["summary"], "Исправил возврат, но только локально.");
        assert_eq!(
            report["decisions"],
            json!([
                {"text":"Решили не менять API","reason":"старые клиенты не готовы."},
                {"text":"Выбрали SQLite","reason":"чтобы не подключаться к сети."},
                {"text":"Оставить очередь.","reason":"запросы нельзя терять."}
            ])
        );
        assert_eq!(report["reasons"], json!(["истёк таймаут."]));
        assert_eq!(
            report["reported"],
            json!([
                "cargo test — 12 passed, 1 ignored.",
                "Сборка не прошла.",
                "E2E не запускал — нет браузера."
            ])
        );
    }

    #[test]
    fn only_a_directly_related_reason_is_attached() {
        let report = extract(
            "We chose Rust because deployment must work offline. Decision: Keep WAL.\n\
            **Rationale**: Avoid blocking readers.\nI decided not to migrate.\n\
            Tests: not run, no runner.\nReason: CI is down.\nRoot cause: Missing certificate.",
        );
        assert_eq!(
            report["decisions"],
            json!([
                {"text":"We chose Rust","reason":"deployment must work offline."},
                {"text":"Keep WAL.","reason":"Avoid blocking readers."},
                {"text":"I decided not to migrate.","reason":""}
            ])
        );
        assert_eq!(
            report["reasons"],
            json!(["CI is down.", "Missing certificate."])
        );
        assert_eq!(report["reported"], json!(["Tests: not run, no runner."]));
    }

    #[test]
    fn no_inference_from_code_examples_plans_questions_or_commands() {
        let report = extract(
            "> Решили развернуть сервис.\n```sh\necho 'Tests passed'\nРешение: деплой\n```\n\
            ~~~\nWe chose Redis.\n~~~\n    Тесты прошли.\n\
            Если тесты прошли, публикуй.\nРешили заменить кэш?\n\
            ## Examples\n- We decided to use a queue.\n## Checks\n\
            - [ ] Run tests\n- `cargo test`\n- npm test\n- echo 'Tests passed'\n\
            - Проверьте, что тесты прошли.\n- Run tests before merging.\n\
            ## Summary\nCache remains disabled.",
        );
        assert_eq!(
            report,
            json!({"summary":"Cache remains disabled.",
            "decisions":[],"reasons":[],"reported":[]})
        );
    }

    #[test]
    fn checks_and_examples_do_not_inherit_the_wrong_section() {
        let report = extract(
            "## Пример\n**Решение:** убрать очередь.\n**Проверки:** успешно.\n\
            ## Решения\n- Оставить очередь. Потому что доставка отложена.\n\
            Тесты не проводились.\nVerification: failed.\nNo tests were run.",
        );
        assert_eq!(
            report["decisions"],
            json!([
                {"text":"Оставить очередь.","reason":"Потому что доставка отложена."}
            ])
        );
        assert_eq!(
            report["reported"],
            json!([
                "Тесты не проводились.",
                "Verification: failed.",
                "No tests were run."
            ])
        );
        assert_eq!(extract("```\nTests passed\n```\nnpm test")["summary"], "");
    }

    #[test]
    fn a_denied_cause_is_not_an_explanation() {
        let report = extract(
            "Решил проблему.\nВыбрали A не потому что дешевле.\nWe chose B not because of speed.",
        );
        assert_eq!(
            report["decisions"],
            json!([
                {"text":"Выбрали A не потому что дешевле.","reason":""},
                {"text":"We chose B not because of speed.","reason":""}
            ])
        );
        assert_eq!(report["reasons"], json!([]));
    }

    #[test]
    fn bounded_unicode_fallback_and_stable_unique_limits() {
        let long = format!("> citation\n{}", "я🌍".repeat(200));
        let report = extract(&long);
        assert_eq!(report["summary"].as_str().unwrap().chars().count(), 300);
        assert!(report["summary"].as_str().unwrap().ends_with("я…"));
        let body = (0..8).map(|i| format!("Decision: Opt {i}.\nRoot cause: Issue {i}.\nTests {i} failed.\nTests {i} failed.\n")).collect::<String>();
        let report = extract(&body);
        assert_eq!(report, extract(&body));
        assert_eq!(report["decisions"].as_array().unwrap().len(), 4);
        assert_eq!(report["reasons"].as_array().unwrap().len(), 3);
        assert_eq!(
            report["reported"],
            json!(["Tests 0 failed.", "Tests 1 failed.", "Tests 2 failed."])
        );
    }
}
