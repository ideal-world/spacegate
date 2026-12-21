//! Stateless bounded streaming JSON control-field scanner & zero-AST byte-span rewriter.
//!
//! Ported from battle-tested `hai-hub-spacegate-plugins/src/plugin/hai/body_json.rs`:
//! scans only top-level control fields (`model`, `stream`, `stream_options`) while ignoring
//! large `messages` / base64 payloads, preventing full AST deserialization/re-serialization CPU
//! and memory amplification on the same-protocol hot path.

use std::collections::{BTreeMap, BTreeSet};
use std::fmt;

use bytes::Bytes;

const CONTROL_LIMIT: usize = 65536;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BodyJsonError {
    message: &'static str,
}

impl BodyJsonError {
    pub const fn invalid() -> Self {
        Self {
            message: "invalid JSON request body",
        }
    }
}

impl fmt::Display for BodyJsonError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.message)
    }
}

impl std::error::Error for BodyJsonError {}

#[derive(Debug, Clone)]
pub struct ControlSpan {
    pub start: u64,
    pub end: u64,
    pub raw: Vec<u8>,
}

#[derive(Debug, Clone, Default)]
pub struct RequestBodyMetadata {
    pub model: Option<String>,
    pub stream: bool,
    pub actual_size: u64,
    pub peak_control_bytes: usize,
    pub controls: BTreeMap<String, ControlSpan>,
    pub root_end: u64,
    pub root_fields: usize,
}

#[derive(Clone, Copy, Debug)]
enum Expect {
    ObjectFirstKey,
    ObjectKey,
    Colon,
    Value,
    ArrayFirstValue,
    ArrayValue,
    CommaObject,
    CommaArray,
}

#[derive(Debug)]
struct Container {
    expect: Expect,
    key: Option<String>,
    options: bool,
    seen: BTreeSet<String>,
}

#[derive(Debug)]
struct Capture {
    name: String,
    start: u64,
    depth: usize,
    raw: Vec<u8>,
}

#[derive(Debug)]
enum Lex {
    None,
    String(StringLex),
    Number(NumberLex),
    Literal {
        expected: &'static [u8],
        index: usize,
    },
}

#[derive(Debug)]
struct StringLex {
    key: bool,
    raw: Option<Vec<u8>>,
    escape: Escape,
    utf8_remaining: u8,
    utf8_next_min: u8,
    utf8_next_max: u8,
}

#[derive(Debug)]
enum Escape {
    Plain,
    Slash,
    Unicode { value: u16, digits: u8, low: bool },
    LowSlash,
    LowU,
}

#[derive(Debug, Clone, Copy)]
enum NumberLex {
    Minus,
    Zero,
    Int,
    Dot,
    Fraction,
    E,
    ESign,
    Exponent,
}

#[derive(Debug)]
pub struct JsonBodyScanner {
    stack: Vec<Container>,
    lex: Lex,
    capture: Option<Capture>,
    meta: RequestBodyMetadata,
    offset: u64,
    started: bool,
    complete: bool,
    control_bytes: usize,
    control_fields: &'static [&'static str],
    strict_model_value: bool,
}

fn invalid() -> BodyJsonError {
    BodyJsonError::invalid()
}

impl Default for JsonBodyScanner {
    fn default() -> Self {
        Self::new()
    }
}

impl JsonBodyScanner {
    /// Strict scanner: rejects non-string/empty/control-char top-level `model`.
    pub fn new() -> Self {
        Self {
            stack: Vec::new(),
            lex: Lex::None,
            capture: None,
            meta: RequestBodyMetadata::default(),
            offset: 0,
            started: false,
            complete: false,
            control_bytes: 0,
            control_fields: &["model", "stream", "stream_options"],
            strict_model_value: true,
        }
    }

    /// Lenient value scanner: validates JSON syntax & duplicate control keys while allowing
    /// empty or non-string `model` (retaining its `ControlSpan` for rewrite).
    pub fn lenient() -> Self {
        Self {
            strict_model_value: false,
            ..Self::new()
        }
    }

    pub fn for_options() -> Self {
        Self {
            control_fields: &["include_usage"],
            ..Self::new()
        }
    }

    pub fn push(&mut self, bytes: &[u8]) -> Result<(), BodyJsonError> {
        for &byte in bytes {
            let mut consumed = false;
            while !consumed {
                consumed = self.step(byte)?;
            }
        }
        Ok(())
    }

    fn consume(&mut self, byte: u8) -> Result<(), BodyJsonError> {
        if let Some(capture) = self.capture.as_mut() {
            if self.control_bytes + capture.raw.len() >= CONTROL_LIMIT {
                return Err(invalid());
            }
            capture.raw.push(byte);
            self.meta.peak_control_bytes = self
                .meta
                .peak_control_bytes
                .max(self.control_bytes + capture.raw.len());
        }
        self.offset = self.offset.checked_add(1).ok_or_else(invalid)?;
        Ok(())
    }

    fn step(&mut self, byte: u8) -> Result<bool, BodyJsonError> {
        let lex = std::mem::replace(&mut self.lex, Lex::None);
        match lex {
            Lex::String(mut string) => {
                if let Some(raw) = string.raw.as_mut() {
                    if raw.len() < 256 {
                        raw.push(byte);
                    } else {
                        string.raw = None;
                    }
                }
                let done = string.step(byte)?;
                self.consume(byte)?;
                if done {
                    if string.key {
                        let key = string
                            .raw
                            .as_deref()
                            .map(serde_json::from_slice::<String>)
                            .transpose()
                            .map_err(|_| invalid())?;
                        let depth = self.stack.len();
                        let frame = self.stack.last_mut().ok_or_else(invalid)?;
                        if let Some(name) = key.as_ref() {
                            let controlled = (depth == 1
                                && self.control_fields.contains(&name.as_str()))
                                || (frame.options && name == "include_usage");
                            if controlled && !frame.seen.insert(name.clone()) {
                                return Err(invalid());
                            }
                        }
                        frame.key = key;
                        frame.expect = Expect::Colon;
                    } else {
                        self.value_done()?;
                    }
                } else {
                    self.lex = Lex::String(string);
                }
                Ok(true)
            }
            Lex::Literal { expected, index } => {
                if byte != expected[index] {
                    return Err(invalid());
                }
                self.consume(byte)?;
                if index + 1 == expected.len() {
                    self.value_done()?;
                } else {
                    self.lex = Lex::Literal {
                        expected,
                        index: index + 1,
                    };
                }
                Ok(true)
            }
            Lex::Number(number) => {
                if let Some(next) = number.step(byte) {
                    self.lex = Lex::Number(next);
                    self.consume(byte)?;
                    Ok(true)
                } else if number.finished()
                    && (byte.is_ascii_whitespace() || matches!(byte, b',' | b']' | b'}'))
                {
                    self.value_done()?;
                    Ok(false)
                } else {
                    Err(invalid())
                }
            }
            Lex::None => self.syntax(byte),
        }
    }

    fn syntax(&mut self, byte: u8) -> Result<bool, BodyJsonError> {
        if matches!(byte, b' ' | b'\n' | b'\r' | b'\t') {
            self.consume(byte)?;
            return Ok(true);
        }
        if self.complete {
            return Err(invalid());
        }
        if !self.started {
            if byte != b'{' {
                return Err(invalid());
            }
            self.started = true;
            self.stack.push(Container {
                expect: Expect::ObjectFirstKey,
                key: None,
                options: false,
                seen: BTreeSet::new(),
            });
            self.consume(byte)?;
            return Ok(true);
        }
        let expect = self.stack.last().ok_or_else(invalid)?.expect;
        match expect {
            Expect::ObjectFirstKey | Expect::ObjectKey => {
                if byte == b'}' && matches!(expect, Expect::ObjectFirstKey) {
                    self.close(byte)?;
                } else if byte == b'"' {
                    self.lex = Lex::String(StringLex::new(true));
                    self.consume(byte)?;
                } else {
                    return Err(invalid());
                }
            }
            Expect::Colon => {
                if byte != b':' {
                    return Err(invalid());
                }
                self.stack.last_mut().unwrap().expect = Expect::Value;
                self.consume(byte)?;
            }
            Expect::CommaObject => match byte {
                b',' => {
                    self.stack.last_mut().unwrap().expect = Expect::ObjectKey;
                    self.consume(byte)?;
                }
                b'}' => self.close(byte)?,
                _ => return Err(invalid()),
            },
            Expect::CommaArray => match byte {
                b',' => {
                    self.stack.last_mut().unwrap().expect = Expect::ArrayValue;
                    self.consume(byte)?;
                }
                b']' => self.close(byte)?,
                _ => return Err(invalid()),
            },
            Expect::Value | Expect::ArrayFirstValue | Expect::ArrayValue => {
                if byte == b']' && matches!(expect, Expect::ArrayFirstValue) {
                    self.close(byte)?;
                    return Ok(true);
                }
                let depth = self.stack.len();
                let key = self.stack.last().and_then(|f| f.key.as_deref());
                if depth == 1 && key.is_some_and(|name| self.control_fields.contains(&name)) {
                    self.capture = Some(Capture {
                        name: key.unwrap().to_owned(),
                        start: self.offset,
                        depth,
                        raw: Vec::new(),
                    });
                }
                match byte {
                    b'{' | b'[' => {
                        if depth >= 128 {
                            return Err(invalid());
                        }
                        let options = depth == 1 && key == Some("stream_options") && byte == b'{';
                        self.stack.push(Container {
                            expect: if byte == b'{' {
                                Expect::ObjectFirstKey
                            } else {
                                Expect::ArrayFirstValue
                            },
                            key: None,
                            options,
                            seen: BTreeSet::new(),
                        });
                    }
                    b'"' => self.lex = Lex::String(StringLex::new(false)),
                    b'-' => self.lex = Lex::Number(NumberLex::Minus),
                    b'0' => self.lex = Lex::Number(NumberLex::Zero),
                    b'1'..=b'9' => self.lex = Lex::Number(NumberLex::Int),
                    b't' => {
                        self.lex = Lex::Literal {
                            expected: b"true",
                            index: 1,
                        }
                    }
                    b'f' => {
                        self.lex = Lex::Literal {
                            expected: b"false",
                            index: 1,
                        }
                    }
                    b'n' => {
                        self.lex = Lex::Literal {
                            expected: b"null",
                            index: 1,
                        }
                    }
                    _ => return Err(invalid()),
                }
                self.consume(byte)?;
            }
        }
        Ok(true)
    }

    fn close(&mut self, byte: u8) -> Result<(), BodyJsonError> {
        let frame = self.stack.last().ok_or_else(invalid)?;
        let object = matches!(
            frame.expect,
            Expect::ObjectFirstKey
                | Expect::ObjectKey
                | Expect::Colon
                | Expect::Value
                | Expect::CommaObject
        );
        if (object && byte != b'}') || (!object && byte != b']') {
            return Err(invalid());
        }
        self.consume(byte)?;
        self.stack.pop();
        if self.stack.is_empty() {
            self.complete = true;
            self.meta.root_end = self.offset - 1;
            Ok(())
        } else {
            self.value_done()
        }
    }

    fn value_done(&mut self) -> Result<(), BodyJsonError> {
        let depth = self.stack.len();
        if self.capture.as_ref().is_some_and(|c| c.depth == depth) {
            let capture = self.capture.take().unwrap();
            match capture.name.as_str() {
                "model" => {
                    if self.strict_model_value {
                        let parsed: String =
                            serde_json::from_slice(&capture.raw).map_err(|_| invalid())?;
                        let name = parsed.trim();
                        if name.is_empty()
                            || name.len() > 256
                            || name.chars().any(char::is_control)
                        {
                            return Err(invalid());
                        }
                        self.meta.model = Some(name.to_owned());
                    } else if let Ok(parsed) = serde_json::from_slice::<String>(&capture.raw) {
                        let name = parsed.trim();
                        if !name.is_empty() {
                            self.meta.model = Some(name.to_owned());
                        }
                    }
                }
                "stream" => self.meta.stream = capture.raw.as_slice() == b"true",
                _ => {}
            }
            self.control_bytes += capture.raw.len();
            self.meta.controls.insert(
                capture.name,
                ControlSpan {
                    start: capture.start,
                    end: self.offset,
                    raw: capture.raw,
                },
            );
        }
        let frame = self.stack.last_mut().ok_or_else(invalid)?;
        frame.expect = match frame.expect {
            Expect::Value => {
                frame.key = None;
                Expect::CommaObject
            }
            Expect::ArrayFirstValue | Expect::ArrayValue => Expect::CommaArray,
            _ => return Err(invalid()),
        };
        if depth == 1 {
            self.meta.root_fields += 1;
        }
        Ok(())
    }

    pub fn finish(mut self) -> Result<RequestBodyMetadata, BodyJsonError> {
        if let Lex::Number(number) = self.lex {
            if number.finished() {
                self.lex = Lex::None;
                self.value_done()?;
            } else {
                return Err(invalid());
            }
        }
        if !self.complete || !matches!(self.lex, Lex::None) || !self.stack.is_empty() {
            return Err(invalid());
        }
        self.meta.actual_size = self.offset;
        Ok(self.meta)
    }
}

impl StringLex {
    fn new(key: bool) -> Self {
        Self {
            key,
            raw: key.then(|| vec![b'"']),
            escape: Escape::Plain,
            utf8_remaining: 0,
            utf8_next_min: 0x80,
            utf8_next_max: 0xbf,
        }
    }

    fn step(&mut self, byte: u8) -> Result<bool, BodyJsonError> {
        match self.escape {
            Escape::Slash => {
                self.escape = match byte {
                    b'"' | b'\\' | b'/' | b'b' | b'f' | b'n' | b'r' | b't' => Escape::Plain,
                    b'u' => Escape::Unicode {
                        value: 0,
                        digits: 0,
                        low: false,
                    },
                    _ => return Err(invalid()),
                }
            }
            Escape::Unicode { value, digits, low } => {
                let digit = (byte as char).to_digit(16).ok_or_else(invalid)? as u16;
                let value = (value << 4) | digit;
                self.escape = if digits < 3 {
                    Escape::Unicode {
                        value,
                        digits: digits + 1,
                        low,
                    }
                } else if low {
                    if !(0xdc00..=0xdfff).contains(&value) {
                        return Err(invalid());
                    }
                    Escape::Plain
                } else if (0xd800..=0xdbff).contains(&value) {
                    Escape::LowSlash
                } else if (0xdc00..=0xdfff).contains(&value) {
                    return Err(invalid());
                } else {
                    Escape::Plain
                };
            }
            Escape::LowSlash => {
                if byte != b'\\' {
                    return Err(invalid());
                }
                self.escape = Escape::LowU;
            }
            Escape::LowU => {
                if byte != b'u' {
                    return Err(invalid());
                }
                self.escape = Escape::Unicode {
                    value: 0,
                    digits: 0,
                    low: true,
                };
            }
            Escape::Plain => {
                if self.utf8_remaining > 0 {
                    if byte < self.utf8_next_min || byte > self.utf8_next_max {
                        return Err(invalid());
                    }
                    self.utf8_remaining -= 1;
                    self.utf8_next_min = 0x80;
                    self.utf8_next_max = 0xbf;
                } else {
                    match byte {
                        b'"' => return Ok(true),
                        b'\\' => self.escape = Escape::Slash,
                        0..=0x1f => return Err(invalid()),
                        0x20..=0x7f => {}
                        0xc2..=0xdf => self.utf8_remaining = 1,
                        0xe0..=0xef => {
                            self.utf8_remaining = 2;
                            self.utf8_next_min = if byte == 0xe0 { 0xa0 } else { 0x80 };
                            self.utf8_next_max = if byte == 0xed { 0x9f } else { 0xbf };
                        }
                        0xf0..=0xf4 => {
                            self.utf8_remaining = 3;
                            self.utf8_next_min = if byte == 0xf0 { 0x90 } else { 0x80 };
                            self.utf8_next_max = if byte == 0xf4 { 0x8f } else { 0xbf };
                        }
                        _ => return Err(invalid()),
                    }
                }
            }
        }
        Ok(false)
    }
}

impl NumberLex {
    fn step(self, byte: u8) -> Option<Self> {
        use NumberLex::*;
        match (self, byte) {
            (Minus, b'0') => Some(Zero),
            (Minus, b'1'..=b'9') => Some(Int),
            (Int, b'0'..=b'9') => Some(Int),
            (Zero | Int, b'.') => Some(Dot),
            (Dot, b'0'..=b'9') => Some(Fraction),
            (Fraction, b'0'..=b'9') => Some(Fraction),
            (Zero | Int | Fraction, b'e' | b'E') => Some(E),
            (E, b'+' | b'-') => Some(ESign),
            (E | ESign | Exponent, b'0'..=b'9') => Some(Exponent),
            _ => None,
        }
    }

    fn finished(self) -> bool {
        matches!(
            self,
            Self::Zero | Self::Int | Self::Fraction | Self::Exponent
        )
    }
}

#[derive(Debug, Clone)]
pub struct BodyPatch {
    pub start: u64,
    pub end: u64,
    pub replacement: Bytes,
}

#[derive(Debug, Clone)]
pub struct RewritePlan {
    pub source_size: u64,
    pub output_size: u64,
    pub patches: Vec<BodyPatch>,
}

impl RewritePlan {
    pub fn from_metadata(
        metadata: &RequestBodyMetadata,
        model: Option<&str>,
        include_usage: bool,
    ) -> Result<Self, BodyJsonError> {
        let mut patches = Vec::new();
        let mut inserts = Vec::new();
        if let Some(model) = model {
            let replacement = serde_json::to_vec(model).map_err(|_| invalid())?;
            if let Some(span) = metadata.controls.get("model") {
                patches.push(BodyPatch {
                    start: span.start,
                    end: span.end,
                    replacement: replacement.into(),
                });
            } else {
                inserts.push(format!(
                    "\"model\":{}",
                    String::from_utf8(replacement).map_err(|_| invalid())?
                ));
            }
        }
        if include_usage && metadata.stream {
            if let Some(span) = metadata.controls.get("stream_options") {
                if span.raw.as_slice() == b"null" {
                    patches.push(BodyPatch {
                        start: span.start,
                        end: span.end,
                        replacement: Bytes::from_static(b"{\"include_usage\":true}"),
                    });
                } else if span.raw.first() == Some(&b'{') {
                    let mut scanner = JsonBodyScanner::for_options();
                    scanner.push(&span.raw)?;
                    let options = scanner.finish()?;
                    if let Some(usage) = options.controls.get("include_usage") {
                        if usage.raw.as_slice() != b"true" {
                            patches.push(BodyPatch {
                                start: span.start + usage.start,
                                end: span.start + usage.end,
                                replacement: Bytes::from_static(b"true"),
                            });
                        }
                    } else {
                        patches.push(BodyPatch {
                            start: span.start + options.root_end,
                            end: span.start + options.root_end,
                            replacement: Bytes::from(format!(
                                "{}\"include_usage\":true",
                                if options.root_fields > 0 { "," } else { "" }
                            )),
                        });
                    }
                }
            } else {
                inserts.push("\"stream_options\":{\"include_usage\":true}".into());
            }
        }
        if !inserts.is_empty() {
            patches.push(BodyPatch {
                start: metadata.root_end,
                end: metadata.root_end,
                replacement: Bytes::from(format!(
                    "{}{}",
                    if metadata.root_fields > 0 { "," } else { "" },
                    inserts.join(",")
                )),
            });
        }
        patches.sort_by_key(|p| p.start);
        let mut output_size = metadata.actual_size;
        let mut end = 0;
        for patch in &patches {
            if patch.start < end || patch.start > patch.end || patch.end > metadata.actual_size {
                return Err(invalid());
            }
            end = patch.end;
            output_size = output_size
                .checked_sub(patch.end - patch.start)
                .and_then(|n| n.checked_add(patch.replacement.len() as u64))
                .ok_or_else(invalid)?;
        }
        Ok(Self {
            source_size: metadata.actual_size,
            output_size,
            patches,
        })
    }

    pub fn apply_bytes(&self, source: &[u8]) -> Result<Bytes, BodyJsonError> {
        if source.len() as u64 != self.source_size {
            return Err(invalid());
        }
        let output_size = usize::try_from(self.output_size).map_err(|_| invalid())?;
        let mut output = Vec::with_capacity(output_size);
        let mut cursor = 0usize;
        for patch in &self.patches {
            let start = usize::try_from(patch.start).map_err(|_| invalid())?;
            let end = usize::try_from(patch.end).map_err(|_| invalid())?;
            if start < cursor || start > end || end > source.len() {
                return Err(invalid());
            }
            output.extend_from_slice(&source[cursor..start]);
            output.extend_from_slice(&patch.replacement);
            cursor = end;
        }
        output.extend_from_slice(&source[cursor..]);
        if output.len() != output_size {
            return Err(invalid());
        }
        Ok(Bytes::from(output))
    }
}

pub struct PatchCursor {
    plan: RewritePlan,
    source_offset: u64,
    next_patch: usize,
}

impl PatchCursor {
    pub fn new(plan: RewritePlan) -> Self {
        Self {
            plan,
            source_offset: 0,
            next_patch: 0,
        }
    }

    pub fn push(&mut self, chunk: Bytes) -> Result<Vec<Bytes>, BodyJsonError> {
        let mut output = Vec::new();
        let mut cursor = 0usize;
        if self
            .source_offset
            .checked_add(chunk.len() as u64)
            .map_or(true, |n| n > self.plan.source_size)
        {
            return Err(invalid());
        }
        while cursor < chunk.len() {
            if let Some(patch) = self.plan.patches.get(self.next_patch) {
                if self.source_offset < patch.start {
                    let take =
                        ((patch.start - self.source_offset) as usize).min(chunk.len() - cursor);
                    output.push(chunk.slice(cursor..cursor + take));
                    cursor += take;
                    self.source_offset += take as u64;
                } else {
                    if self.source_offset == patch.start {
                        output.push(patch.replacement.clone());
                    }
                    let take =
                        ((patch.end - self.source_offset) as usize).min(chunk.len() - cursor);
                    cursor += take;
                    self.source_offset += take as u64;
                    if self.source_offset == patch.end {
                        self.next_patch += 1;
                    }
                }
            } else {
                output.push(chunk.slice(cursor..));
                self.source_offset += (chunk.len() - cursor) as u64;
                cursor = chunk.len();
            }
        }
        Ok(output)
    }

    pub fn finish(&mut self) -> Result<Vec<Bytes>, BodyJsonError> {
        if self.source_offset != self.plan.source_size {
            return Err(invalid());
        }
        let mut output = Vec::new();
        while let Some(patch) = self.plan.patches.get(self.next_patch) {
            if patch.start != self.source_offset || patch.end != self.source_offset {
                return Err(invalid());
            }
            output.push(patch.replacement.clone());
            self.next_patch += 1;
        }
        Ok(output)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lenient_scanner_captures_non_string_or_empty_model_span_for_rewrite() {
        for raw in [
            br#"{"model":"","messages":[{"role":"user","content":"hi"}]}"#.as_slice(),
            br#"{"model":null,"messages":[]}"#.as_slice(),
            br#"{"model":123,"stream":true}"#.as_slice(),
        ] {
            let mut scanner = JsonBodyScanner::lenient();
            scanner.push(raw).expect("lenient scanner accepts JSON object");
            let meta = scanner.finish().expect("finish succeeds");
            assert_eq!(meta.model, None);
            assert!(meta.controls.contains_key("model"));
            let plan =
                RewritePlan::from_metadata(&meta, Some("provider-model"), true).expect("plan");
            let rewritten = plan.apply_bytes(raw).expect("apply bytes");
            let parsed: serde_json::Value = serde_json::from_slice(&rewritten).expect("valid JSON");
            assert_eq!(parsed["model"], "provider-model");
        }
    }

    #[test]
    fn apply_bytes_preserves_unmodified_whitespace_and_key_order() {
        let raw = br#"{  "z_first": 1,  "model": "old", "messages": [ { "content" : "keep  spaces" } ] , "stream" : true }"#;
        let mut scanner = JsonBodyScanner::lenient();
        scanner.push(raw).expect("scan");
        let meta = scanner.finish().expect("finish");
        let plan = RewritePlan::from_metadata(&meta, Some("new-model"), true).expect("plan");
        let rewritten = plan.apply_bytes(raw).expect("apply");
        let expected = br#"{  "z_first": 1,  "model": "new-model", "messages": [ { "content" : "keep  spaces" } ] , "stream" : true ,"stream_options":{"include_usage":true}}"#;
        assert_eq!(rewritten.as_ref(), expected.as_slice());
    }
}
