//! Server-rendered Open Graph / `<title>` metadata for direct links (`/tag/{number}`,
//! `/station/{sig}`, `/storning/{id}`), so links pasted in messages show what's selected.

use northstack::axum::{
    Router,
    extract::{Path, State},
    http::{StatusCode, header},
    response::{IntoResponse, Response},
    routing::get,
};

use super::db;
use crate::AppState;

type IndexFn = fn() -> Option<Vec<u8>>;

pub fn routes(index_html: IndexFn) -> Router<AppState> {
    Router::new()
        .route(
            "/tag/{number}",
            get(move |state, path| train_page(state, path, index_html)),
        )
        .route(
            "/station/{sig}",
            get(move |state, path| station_page(state, path, index_html)),
        )
        .route(
            "/storning/{id}",
            get(move |state, path| disruption_page(state, path, index_html)),
        )
}

async fn train_page(
    State(state): State<AppState>,
    Path(number): Path<String>,
    index_html: IndexFn,
) -> Response {
    let number = number.trim();
    let (title, desc) = match db::train(&state.db, number).await {
        Ok(Some(t)) => {
            let title = if !t.to.is_empty() {
                format!("Tåg {} mot {} · Tuff", t.number, t.to)
            } else {
                format!("Tåg {} · Tuff", t.number)
            };
            let mut parts = Vec::new();
            let head = if !t.product.is_empty() {
                t.product.clone()
            } else {
                format!("Tåg {}", t.number)
            };
            if !t.from.is_empty() && !t.to.is_empty() {
                parts.push(format!("{head} från {} till {}", t.from, t.to));
            } else if !t.to.is_empty() {
                parts.push(format!("{head} mot {}", t.to));
            } else {
                parts.push(head);
            }
            if let Some(d) = t.delay_min
                && d >= 1
            {
                parts.push(format!("+{d} min"));
            }
            parts.push("Följ live på Tuff".into());
            (title, parts.join(" · "))
        }
        _ => (
            format!("Tåg {number} · Tuff"),
            format!("Följ tåg {number} live på kartan med rutt, tidtabell och förseningar."),
        ),
    };
    render_html(index_html, &title, &desc)
}

async fn station_page(
    State(state): State<AppState>,
    Path(sig): Path<String>,
    index_html: IndexFn,
) -> Response {
    let sig = sig.trim();
    let (title, desc) = match db::map_station(&state.db, sig).await {
        Ok(Some(s)) => (
            format!("{} · Tuff", s.name),
            format!("Live avgångar, ankomster och spår för {} på Tuff.", s.name),
        ),
        _ => (
            format!("Station {sig} · Tuff"),
            "Live avgångar, ankomster och spår på Tuff.".into(),
        ),
    };
    render_html(index_html, &title, &desc)
}

async fn disruption_page(
    State(state): State<AppState>,
    Path(id): Path<String>,
    index_html: IndexFn,
) -> Response {
    let id = id.trim();
    let (title, desc) = match db::disruption(&state.db, id).await {
        Ok(Some(d)) => {
            let title = if !d.place.is_empty() {
                format!("Störning: {} ({}) · Tuff", d.reason, d.place)
            } else {
                format!("Störning: {} · Tuff", d.reason)
            };
            let desc = d
                .header
                .or(d.description)
                .map(|s| truncate(&s, 220))
                .unwrap_or_else(|| {
                    if !d.place.is_empty() {
                        format!("Trafikstörning vid {}. Se på kartan i Tuff.", d.place)
                    } else {
                        "Aktuell trafikstörning på Sveriges järnvägar i realtid.".into()
                    }
                });
            (title, desc)
        }
        _ => (
            "Störning · Tuff".into(),
            "Aktuella trafikstörningar på Sveriges järnvägar i realtid.".into(),
        ),
    };
    render_html(index_html, &title, &desc)
}

fn render_html(index_html: IndexFn, title: &str, description: &str) -> Response {
    let Some(bytes) = index_html() else {
        return (
            StatusCode::NOT_FOUND,
            "frontend not built: run `just web` (or `just build` for a release binary)",
        )
            .into_response();
    };
    let html = String::from_utf8_lossy(&bytes);
    let body = inject_meta(&html, title, description);
    (
        [
            (header::CONTENT_TYPE, "text/html; charset=utf-8"),
            (header::CACHE_CONTROL, "no-cache"),
        ],
        body,
    )
        .into_response()
}

fn inject_meta(html: &str, title: &str, description: &str) -> String {
    let esc_title = escape_html(title);
    let esc_desc = escape_html(description);
    let mut out = replace_between(
        html,
        "<title>",
        "</title>",
        &format!("<title>{esc_title}</title>"),
    );
    out = replace_meta(&out, "name=\"description\"", &esc_desc);
    out = replace_meta(&out, "property=\"og:title\"", &esc_title);
    out = replace_meta(&out, "property=\"og:description\"", &esc_desc);
    out
}

fn replace_between(html: &str, start: &str, end: &str, replacement: &str) -> String {
    let Some(s) = html.find(start) else {
        return html.to_string();
    };
    let Some(e_rel) = html[s + start.len()..].find(end) else {
        return html.to_string();
    };
    let e = s + start.len() + e_rel + end.len();
    let mut out = String::with_capacity(html.len() + replacement.len());
    out.push_str(&html[..s]);
    out.push_str(replacement);
    out.push_str(&html[e..]);
    out
}

fn replace_meta(html: &str, attr: &str, value: &str) -> String {
    let needle = format!("<meta {attr} ");
    let Some(s) = html.find(&needle) else {
        return html.to_string();
    };
    let Some(e_rel) = html[s..].find('>') else {
        return html.to_string();
    };
    let e = s + e_rel + 1;
    let replacement = format!("<meta {attr} content=\"{value}\" />");
    let mut out = String::with_capacity(html.len() + replacement.len());
    out.push_str(&html[..s]);
    out.push_str(&replacement);
    out.push_str(&html[e..]);
    out
}

fn escape_html(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for c in s.chars() {
        match c {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            _ => out.push(c),
        }
    }
    out
}

fn truncate(s: &str, max_chars: usize) -> String {
    let mut chars = s.chars();
    let taken: String = chars.by_ref().take(max_chars).collect();
    if chars.next().is_some() {
        format!("{taken}…")
    } else {
        taken
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const SAMPLE: &str = concat!(
        "<!doctype html><html><head>",
        "<title>Tuff — Sveriges tåg live</title>",
        "<meta name=\"description\" content=\"Default desc\" />",
        "<meta property=\"og:title\" content=\"Tuff — Sveriges tåg live\" />",
        "<meta property=\"og:description\" content=\"Default desc\" />",
        "</head><body></body></html>",
    );

    #[test]
    fn injects_and_escapes_title_and_og_tags() {
        let html = inject_meta(SAMPLE, "Tåg 538 <\"test\"> · Tuff", "SJ & vänner");
        assert!(html.contains("<title>Tåg 538 &lt;&quot;test&quot;&gt; · Tuff</title>"));
        assert!(html.contains("<meta name=\"description\" content=\"SJ &amp; vänner\" />"));
        assert!(html.contains(
            "<meta property=\"og:title\" content=\"Tåg 538 &lt;&quot;test&quot;&gt; · Tuff\" />"
        ));
        assert!(html.contains("<meta property=\"og:description\" content=\"SJ &amp; vänner\" />"));
    }
}
