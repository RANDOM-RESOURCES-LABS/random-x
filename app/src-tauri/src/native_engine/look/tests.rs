use super::*;

fn ws(name: &str) -> PathBuf {
    let d = std::env::temp_dir().join(format!(
        "random-look-{name}-{}",
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&d).unwrap();
    d
}

#[test]
fn opens_web_addresses_and_workspace_files_only() {
    let d = ws("url");
    std::fs::write(d.join("index.html"), "<h1>hi</h1>").unwrap();
    assert_eq!(
        resolve_url("http://localhost:5173/", &d).unwrap(),
        "http://localhost:5173/"
    );
    assert_eq!(
        resolve_url("localhost:3000", &d).unwrap(),
        "http://localhost:3000"
    );
    assert!(
        resolve_url("index.html", &d)
            .unwrap()
            .starts_with("file:///")
    );
    assert!(resolve_url("missing.html", &d).is_err());
    assert!(resolve_url("../../etc/passwd", &d).is_err());
    assert!(resolve_url("ftp://example.com", &d).is_err());
    assert!(resolve_url("javascript:alert(1)", &d).is_err());
    let _ = std::fs::remove_dir_all(&d);
}

#[test]
fn this_computers_pages_are_local_other_sites_are_not() {
    for u in [
        "http://localhost:5173/",
        "http://127.0.0.1:8000/x",
        "http://[::1]:3000",
        "localhost:3000",
        "index.html",
        "file:///a/b.html",
    ] {
        assert!(is_local(u), "{u}");
    }
    for u in [
        "https://example.com",
        "http://localhost.evil.com/",
        "http://10.0.0.5:3000",
        "http://127.0.0.1.nip.io",
    ] {
        assert!(!is_local(u), "{u}");
    }
}

#[test]
fn the_report_lists_problems_first_and_says_none_when_clean() {
    let outline = json!({ "title": "Shop", "headings": ["Cart"], "buttons": ["Pay"], "links": [], "fields": ["Email"],
                          "images_missing": [], "overflow": null, "text": "Cart\nPay" });
    let clean = report("phone", 390, 844, &outline, &Findings::default(), &[]);
    assert!(clean.contains("## phone (390×844) — \"Shop\""));
    assert!(clean.contains("Problems: none"));
    assert!(clean.contains("Buttons: Pay"));
    let f = Findings {
        console: vec!["error: boom".into()],
        exceptions: vec!["TypeError: x is undefined".into()],
        failed: vec!["HTTP 404 http://localhost:3000/app.js".into()],
    };
    let mut o2 = outline.clone();
    o2["overflow"] = json!("the page is 500px wide in a 390px screen (sideways scrolling)");
    let bad = report("phone", 390, 844, &o2, &f, &["clicked #pay".into()]);
    assert!(bad.contains("- uncaught: TypeError: x is undefined"));
    assert!(bad.contains("- console error: boom"));
    assert!(bad.contains("- request HTTP 404"));
    assert!(bad.contains("- layout: the page is 500px wide"));
    assert!(bad.contains("Steps: clicked #pay"));
}

/// Against a real page in a real headless browser (skipped when none is installed).
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn looks_at_a_real_page_and_finds_what_is_wrong() {
    if find_browser().is_none() {
        eprintln!("no Chrome-family browser: skipped");
        return;
    }
    let d = ws("live");
    std::fs::write(
        d.join("index.html"),
        r#"<!doctype html><title>Demo</title><h1>Hello</h1>
<input id="name" placeholder="Your name"><button id="go" onclick="document.querySelector('h1').textContent='Hi ' + document.querySelector('#name').value">Greet</button>
<img src="missing.png"><script>console.error('boom from page'); setTimeout(() => { undefinedFn(); }, 10);</script>"#,
    )
    .unwrap();
    let out = run(
        &json!({ "url": "index.html", "widths": ["phone", "desktop"],
                 "steps": [{ "type": { "selector": "#name", "text": "Ada" } }, { "click": "#go" }] }),
        &d,
    )
    .await;
    assert!(out.ok, "{}", out.text);
    assert_eq!(out.images.len(), 2);
    assert!(out.images[0].starts_with("data:image/jpeg;base64,"));
    assert!(
        out.text.contains("## phone (390×844) — \"Demo\""),
        "{}",
        out.text
    );
    assert!(out.text.contains("Hi Ada"), "the steps ran: {}", out.text);
    assert!(out.text.contains("boom from page"), "{}", out.text);
    assert!(out.text.contains("undefinedFn"), "{}", out.text);
    assert!(out.text.contains("Buttons: Greet"), "{}", out.text);
    let missing = run(&json!({ "url": "http://127.0.0.1:9/" }), &d).await;
    assert!(!missing.ok, "{}", missing.text);
    shutdown().await;
    let _ = std::fs::remove_dir_all(&d);
}
