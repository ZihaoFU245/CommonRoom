pub(crate) struct Preview {
    pub(crate) body: String,
    pub(crate) media_id: Option<uuid::Uuid>,
    pub(crate) media_svg: bool,
}

fn image_id(target: &str, media_bases: &[String]) -> Option<uuid::Uuid> {
    let path = target.split(['?', '#']).next()?;
    if !path.starts_with('/') {
        // Only accept exact configured origin + deployment path, never a wildcard.
        let file = media_bases
            .iter()
            .find_map(|base| path.strip_prefix(base))?;
        return canonical_id(file);
    }
    let (base, file) = path.rsplit_once("/api/media/")?;
    if !base.split('/').all(|segment| {
        segment
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-'))
    }) || (!base.is_empty() && !base.starts_with('/'))
        || target.starts_with("//")
    {
        return None;
    }
    canonical_id(file)
}

fn canonical_id(file: &str) -> Option<uuid::Uuid> {
    let id = file.strip_suffix("/file")?;
    let parsed = uuid::Uuid::parse_str(id).ok()?;
    (parsed.to_string() == id).then_some(parsed)
}

const REPLY_CHARS: usize = 160;
pub(crate) const PUSH_CHARS: usize = 200;

#[derive(Clone, Copy, PartialEq, Eq)]
enum Surface {
    Push,
    Reply,
}

pub(crate) fn push(source: &str, markdown: bool, media_bases: &[String]) -> Preview {
    if !markdown {
        return Preview {
            body: truncate_preview(source, Surface::Push),
            media_id: None,
            media_svg: false,
        };
    }
    render(source, Surface::Push, media_bases)
}

pub(crate) fn reply(source: &str, markdown: bool, media_bases: &[String]) -> Preview {
    if !markdown {
        return Preview {
            body: source.chars().take(REPLY_CHARS).collect(),
            media_id: None,
            media_svg: false,
        };
    }
    // A single line without Markdown delimiters needs only whitespace and length handling.
    if !source.bytes().any(|b| b"\r\n\t\\`*_~[<>&#-+|".contains(&b))
        && !source
            .trim_start()
            .starts_with(|c: char| c.is_ascii_digit())
    {
        return Preview {
            body: truncate_preview(source, Surface::Reply),
            media_id: None,
            media_svg: false,
        };
    }
    render(source, Surface::Reply, media_bases)
}

fn render(source: &str, surface: Surface, media_bases: &[String]) -> Preview {
    let mut media_id = None;
    let mut media_svg = false;
    let reply = surface == Surface::Reply;
    let mut has_image = false;
    let mut label_depth = 0;
    use pulldown_cmark::{Event as Markdown, Options, Parser, Tag, TagEnd};

    let mut text = String::new();
    for event in Parser::new_ext(
        source,
        Options::ENABLE_TABLES | Options::ENABLE_STRIKETHROUGH,
    ) {
        // The thumbnail replaces the whole label, including nested formatting.
        if label_depth > 0 {
            match event {
                Markdown::Start(_) => label_depth += 1,
                Markdown::End(_) => label_depth -= 1,
                _ => {}
            }
            continue;
        }
        match event {
            Markdown::Text(value) | Markdown::Code(value) => text.push_str(&value),
            Markdown::Html(value) | Markdown::InlineHtml(value) if reply => text.push_str(&value),
            Markdown::SoftBreak => text.push(' '),
            Markdown::HardBreak => text.push('\n'),
            Markdown::Start(Tag::Link {
                dest_url, title, ..
            }) if reply && &*title == "media:svg" => {
                if let Some(id) = image_id(&dest_url, media_bases) {
                    if media_id.is_none() {
                        media_id = Some(id);
                        media_svg = true;
                    }
                    push_space(&mut text);
                    label_depth = 1;
                }
            }
            Markdown::Start(Tag::Image { dest_url, .. }) => {
                has_image = true;
                if media_id.is_none() {
                    media_id = image_id(&dest_url, media_bases);
                }
                push_space(&mut text);
                if reply {
                    label_depth = 1;
                } else {
                    text.push('📷');
                    text.push(' ');
                }
            }
            Markdown::Start(Tag::Item) => {
                push_space(&mut text);
                text.push('•');
                text.push(' ');
            }
            Markdown::Start(Tag::TableCell) => {
                if !text.is_empty() && !text.ends_with('\n') {
                    text.push_str(" · ");
                }
            }
            Markdown::Start(Tag::Paragraph)
            | Markdown::End(TagEnd::Paragraph)
            | Markdown::Start(Tag::Heading { .. })
            | Markdown::End(TagEnd::Heading(_))
            | Markdown::Start(Tag::CodeBlock(_))
            | Markdown::End(TagEnd::CodeBlock) => push_space(&mut text),
            Markdown::Rule => push_space(&mut text),
            _ => {}
        }
    }
    let mut body = truncate_preview(&text, surface);
    if reply && has_image && media_id.is_none() && body.is_empty() {
        body.push_str("Image");
    }
    Preview {
        body,
        media_id,
        media_svg,
    }
}

/// Keep one separating space between Markdown blocks.
fn push_space(text: &mut String) {
    if !text.is_empty() && !text.ends_with([' ', '\n']) {
        text.push(' ');
    }
}

/// Collapse whitespace and cut to the preview length without splitting a
/// character.
fn truncate_preview(text: &str, surface: Surface) -> String {
    let max = match surface {
        Surface::Push => PUSH_CHARS,
        Surface::Reply => REPLY_CHARS,
    };
    let mut body = String::with_capacity(text.len().min(max));
    let mut remaining = max;
    let mut separator = None;
    for ch in text.chars() {
        if ch.is_whitespace() {
            if !body.is_empty() {
                if ch == '\n' && surface == Surface::Push {
                    separator = Some('\n');
                } else {
                    separator.get_or_insert(' ');
                }
            }
            continue;
        }
        // Defer whitespace until a word follows, so trailing spaces never cause truncation.
        for next in separator.take().into_iter().chain([ch]) {
            if remaining == 0 {
                // Push has a separate ellipsis allowance. Quotes include it in their limit.
                if surface == Surface::Reply {
                    body.pop();
                }
                body.push('…');
                return body;
            }
            body.push(next);
            remaining -= 1;
        }
    }
    body
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn replies_clean_markdown_without_requiring_a_thumbnail() {
        for (source, expected) in [
            (
                "# Update\n\n**Ready** for [review](https://example.com)",
                "Update Ready for review",
            ),
            ("~~old~~ and `**literal**`", "old and **literal**"),
            ("1. first\n2. next", "• first • next"),
            ("  hello   world  ", "hello world"),
            ("![file.png](https://example.com/file.png)", "Image"),
            (
                "![file.png](https://example.com/file.png) **Caption**",
                "Caption",
            ),
        ] {
            let quote = reply(source, true, &[]);
            assert_eq!(quote.body, expected, "{source}");
            assert_eq!(quote.media_id, None);
            assert!(!quote.media_svg);
            assert_eq!(reply(source, false, &[]).body, source);
        }
    }

    #[test]
    fn reply_limit_is_independent_of_markdown_syntax() {
        let text = "界".repeat(REPLY_CHARS + 1);
        let expected = format!("{}…", "界".repeat(REPLY_CHARS - 1));
        assert_eq!(reply(&text, true, &[]).body, expected);
        assert_eq!(reply(&format!("**{text}**"), true, &[]).body, expected);
        assert_eq!(reply(&text, false, &[]).body, "界".repeat(REPLY_CHARS));
    }

    #[test]
    fn push_keeps_plain_text_literal_and_matches_configured_media_bases() {
        let id = "2b0f3c1a-1234-4abc-9def-0123456789ab";
        let bases = vec!["https://chat.example/chat/api/media/".to_owned()];
        let source = format!("**Literal** ![photo](https://chat.example/chat/api/media/{id}/file)");
        let plain = push(&source, false, &bases);
        assert_eq!(plain.body, source);
        assert_eq!(plain.media_id, None);

        let markdown = push(&source, true, &bases);
        assert_eq!(markdown.body, "Literal 📷 photo");
        assert_eq!(
            markdown.media_id.map(|id| id.to_string()).as_deref(),
            Some(id)
        );
    }
}
