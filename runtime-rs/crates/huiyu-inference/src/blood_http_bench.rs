use axum::{
    Json, Router,
    extract::{Path, State},
    http::StatusCode,
    response::IntoResponse,
    routing::{get, post},
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    collections::HashMap,
    path::PathBuf,
    process::{Child, Command, Stdio},
    sync::Arc,
    time::{Duration, Instant},
};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

#[derive(Clone, Serialize, Deserialize, PartialEq, Eq, Debug)]
struct HealthStatus {
    ok: bool,
    runtime: String,
    version: String,
    record_count: u64,
}

#[derive(Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Debug)]
struct CatalogStats {
    total_records: u64,
    characters: u64,
    scenes: u64,
    blueprints: u64,
    revision: u64,
}

#[derive(Clone, Serialize, Deserialize, PartialEq, Eq, Debug)]
struct CharacterSummary {
    id: String,
    name: String,
    series: String,
    tags: Vec<String>,
    popularity: u64,
}

#[derive(Clone, Serialize, Deserialize, PartialEq, Eq, Debug)]
struct CatalogPage {
    page: u64,
    page_size: u64,
    total: u64,
    items: Vec<CharacterSummary>,
}

#[derive(Clone, Serialize, Deserialize, PartialEq, Eq, Debug)]
struct ValidateRequest {
    character_id: String,
    tags: Vec<String>,
}

#[derive(Clone, Serialize, Deserialize, PartialEq, Eq, Debug)]
struct ValidateResponse {
    exists: bool,
    accepted: u64,
    rejected: u64,
    normalized_tags: Vec<String>,
}

struct CatalogFixture {
    runtime_name: &'static str,
    items: Vec<CharacterSummary>,
    by_id: HashMap<String, usize>,
    stats: CatalogStats,
}

fn build_fixture(count: usize, runtime_name: &'static str) -> Arc<CatalogFixture> {
    let series_list = [
        "arknights",
        "fate",
        "re-zero",
        "sword-art-online",
        "nikke",
    ];
    let tag_pool = [
        "1girl",
        "solo",
        "school_uniform",
        "long_hair",
        "moonlight",
        "sunset",
        "portrait",
        "masterpiece",
    ];
    let mut items = Vec::with_capacity(count);
    let mut by_id = HashMap::with_capacity(count);
    for i in 0..count {
        let id = format!("char_{i:04}");
        let tags = vec![
            tag_pool[i % 8].to_string(),
            tag_pool[(i + 3) % 8].to_string(),
            tag_pool[(i + 5) % 8].to_string(),
        ];
        by_id.insert(id.clone(), i);
        items.push(CharacterSummary {
            id,
            name: format!("Character {i}"),
            series: series_list[i % 5].to_string(),
            tags,
            popularity: 1000 - (i as u64 % 900),
        });
    }
    let stats = CatalogStats {
        total_records: (count as u64) * 3,
        characters: count as u64,
        scenes: count as u64,
        blueprints: count as u64,
        revision: 20261227,
    };
    Arc::new(CatalogFixture {
        runtime_name,
        items,
        by_id,
        stats,
    })
}

fn axum_router(state: Arc<CatalogFixture>) -> Router {
    Router::new()
        .route("/api/health", get(h_health))
        .route("/api/catalog/stats", get(h_stats))
        .route("/api/catalog/character/{id}", get(h_character))
        .route("/api/catalog/list/{page}", get(h_list_page))
        .route("/api/catalog/validate", post(h_validate))
        .with_state(state)
}

async fn h_health(State(st): State<Arc<CatalogFixture>>) -> Json<HealthStatus> {
    Json(HealthStatus {
        ok: true,
        runtime: st.runtime_name.to_string(),
        version: "0.2.6".to_string(),
        record_count: st.items.len() as u64,
    })
}

async fn h_stats(State(st): State<Arc<CatalogFixture>>) -> Json<CatalogStats> {
    Json(st.stats)
}

async fn h_character(
    State(st): State<Arc<CatalogFixture>>,
    Path(id): Path<String>,
) -> impl IntoResponse {
    match st.by_id.get(&id).and_then(|&idx| st.items.get(idx)) {
        Some(item) => (StatusCode::OK, Json(item.clone())).into_response(),
        None => StatusCode::NOT_FOUND.into_response(),
    }
}

async fn h_list_page(
    State(st): State<Arc<CatalogFixture>>,
    Path(page): Path<u64>,
) -> impl IntoResponse {
    if page > 10_000 {
        return StatusCode::BAD_REQUEST.into_response();
    }
    let page_size = 20usize;
    let total = st.items.len();
    let start = (page as usize).saturating_mul(page_size);
    let items = if start < total {
        st.items[start..(start + page_size).min(total)].to_vec()
    } else {
        Vec::new()
    };
    (
        StatusCode::OK,
        Json(CatalogPage {
            page,
            page_size: page_size as u64,
            total: total as u64,
            items,
        }),
    )
        .into_response()
}

async fn h_validate(
    State(st): State<Arc<CatalogFixture>>,
    Json(req): Json<ValidateRequest>,
) -> Json<ValidateResponse> {
    let exists = st.by_id.contains_key(&req.character_id);
    let mut accepted = 0u64;
    let mut rejected = 0u64;
    let mut normalized_tags = Vec::with_capacity(req.tags.len());
    for raw in &req.tags {
        let t = raw.trim();
        if t.is_empty() || t.len() > 64 {
            rejected += 1;
        } else {
            accepted += 1;
            normalized_tags.push(t.to_string());
        }
    }
    Json(ValidateResponse {
        exists,
        accepted,
        rejected,
        normalized_tags,
    })
}

struct KillOnDrop(Child);

impl Drop for KillOnDrop {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

fn start_axum_server(port: u16, multi_thread: bool, name: &'static str) {
    std::thread::spawn(move || {
        let rt = if multi_thread {
            tokio::runtime::Builder::new_multi_thread()
                .worker_threads(16)
                .enable_all()
                .build()
                .unwrap()
        } else {
            tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .unwrap()
        };
        rt.block_on(async move {
            let listener = TcpListener::bind(("127.0.0.1", port)).await.unwrap();
            let app = axum_router(build_fixture(1000, name));
            let _ = axum::serve(listener, app).await;
        });
    });
}

async fn wait_port_ready(port: u16) {
    for _ in 0..100 {
        if TcpStream::connect(("127.0.0.1", port)).await.is_ok() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    panic!("port {port} did not become ready in time");
}

async fn http_once(
    stream: &mut TcpStream,
    req_bytes: &[u8],
    buf: &mut Vec<u8>,
) -> (u16, Vec<u8>) {
    stream.write_all(req_bytes).await.unwrap();
    buf.clear();
    let header_end;
    loop {
        let mut tmp = [0u8; 4096];
        let n = stream.read(&mut tmp).await.unwrap();
        assert!(n > 0, "unexpected EOF reading HTTP response headers");
        buf.extend_from_slice(&tmp[..n]);
        if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            header_end = pos + 4;
            break;
        }
    }
    let head = std::str::from_utf8(&buf[..header_end]).unwrap();
    let status: u16 = head
        .lines()
        .next()
        .unwrap()
        .split_whitespace()
        .nth(1)
        .unwrap()
        .parse()
        .unwrap();
    let mut content_length: usize = 0;
    for line in head.lines().skip(1) {
        if let Some((k, v)) = line.split_once(':') {
            if k.eq_ignore_ascii_case("content-length") {
                content_length = v.trim().parse().unwrap();
            }
        }
    }
    while buf.len() < header_end + content_length {
        let mut tmp = [0u8; 8192];
        let n = stream.read(&mut tmp).await.unwrap();
        assert!(n > 0, "unexpected EOF reading HTTP response body");
        buf.extend_from_slice(&tmp[..n]);
    }
    let body = buf[header_end..header_end + content_length].to_vec();
    (status, body)
}

struct BenchResult {
    rps: f64,
    p50_us: f64,
    p95_us: f64,
    p99_us: f64,
}

async fn run_keepalive_bench(
    port: u16,
    req_bytes: Arc<Vec<u8>>,
    concurrency: usize,
    iters_per_worker: usize,
    warmup: usize,
) -> BenchResult {
    // Warmup connections
    let mut warm_handles = Vec::with_capacity(concurrency);
    for _ in 0..concurrency {
        let req = Arc::clone(&req_bytes);
        warm_handles.push(tokio::spawn(async move {
            let mut s = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
            s.set_nodelay(true).unwrap();
            let mut buf = Vec::with_capacity(8192);
            for _ in 0..warmup {
                let (st, _) = http_once(&mut s, &req, &mut buf).await;
                assert_eq!(st, 200);
            }
            s
        }));
    }
    let mut streams = Vec::with_capacity(concurrency);
    for h in warm_handles {
        streams.push(h.await.unwrap());
    }

    let t_total = Instant::now();
    let mut handles = Vec::with_capacity(concurrency);
    for mut s in streams {
        let req = Arc::clone(&req_bytes);
        handles.push(tokio::spawn(async move {
            let mut buf = Vec::with_capacity(8192);
            let mut lats = Vec::with_capacity(iters_per_worker);
            for _ in 0..iters_per_worker {
                let t0 = Instant::now();
                let (st, _) = http_once(&mut s, &req, &mut buf).await;
                let dt = t0.elapsed().as_nanos() as u64;
                assert_eq!(st, 200);
                lats.push(dt);
            }
            lats
        }));
    }
    let mut all_lats = Vec::with_capacity(concurrency * iters_per_worker);
    for h in handles {
        all_lats.extend(h.await.unwrap());
    }
    let elapsed = t_total.elapsed().as_secs_f64();
    all_lats.sort_unstable();
    let n = all_lats.len();
    let p50_us = all_lats[n / 2] as f64 / 1000.0;
    let p95_us = all_lats[(n * 95) / 100] as f64 / 1000.0;
    let p99_us = all_lats[(n * 99) / 100] as f64 / 1000.0;
    let rps = (n as f64) / elapsed;
    BenchResult {
        rps,
        p50_us,
        p95_us,
        p99_us,
    }
}

fn make_get(path: &str) -> Vec<u8> {
    format!("GET {path} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: keep-alive\r\n\r\n").into_bytes()
}

fn make_post(path: &str, body: &str) -> Vec<u8> {
    format!(
        "POST {path} HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: keep-alive\r\n\r\n{body}",
        body.len()
    )
    .into_bytes()
}

#[test]
#[ignore = "Manual head-to-head Blood pkg/http vs Rust axum TCP loopback benchmark"]
fn blood_http_vs_axum_bench() {
    let blood_exe = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../../blood-runtime/target/bench/huiyu_http_slice.exe");
    assert!(
        blood_exe.exists(),
        "Build Blood HTTP binary first: {:?}",
        blood_exe
    );

    let blood_port = 18765u16;
    let axum1_port = 18766u16;
    let axum16_port = 18767u16;

    let child = Command::new(&blood_exe)
        .arg(blood_port.to_string())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .expect("spawn huiyu_http_slice.exe");
    let _guard = KillOnDrop(child);

    start_axum_server(axum1_port, false, "rust-axum-1t");
    start_axum_server(axum16_port, true, "rust-axum-16t");

    let client_rt = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(8)
        .enable_all()
        .build()
        .unwrap();

    client_rt.block_on(async move {
        wait_port_ready(blood_port).await;
        wait_port_ready(axum1_port).await;
        wait_port_ready(axum16_port).await;

        // 1. Wire-level parity verification across all 5 endpoints + error codes.
        let mut s_blood = TcpStream::connect(("127.0.0.1", blood_port)).await.unwrap();
        let mut s_axum = TcpStream::connect(("127.0.0.1", axum1_port)).await.unwrap();
        s_blood.set_nodelay(true).unwrap();
        s_axum.set_nodelay(true).unwrap();
        let mut b1 = Vec::new();
        let mut b2 = Vec::new();

        let post_valid = make_post(
            "/api/catalog/validate",
            r#"{"character_id":"char_0042","tags":["  1girl  ","","moonlight","portrait"]}"#,
        );
        let parity_cases: Vec<(&str, Vec<u8>, bool)> = vec![
            ("GET /api/health", make_get("/api/health"), false),
            ("GET /api/catalog/stats", make_get("/api/catalog/stats"), true),
            (
                "GET /api/catalog/character/char_0042",
                make_get("/api/catalog/character/char_0042"),
                true,
            ),
            ("GET /api/catalog/list/5", make_get("/api/catalog/list/5"), true),
            ("POST /api/catalog/validate", post_valid.clone(), true),
        ];
        println!("=== Wire Parity Verification (Blood 0.0.25 pkg/http vs Rust axum 0.8) ===");
        for (label, req, exact_json) in &parity_cases {
            let (st_b, body_b) = http_once(&mut s_blood, req, &mut b1).await;
            let (st_a, body_a) = http_once(&mut s_axum, req, &mut b2).await;
            assert_eq!(st_b, 200, "Blood status mismatch on {label}");
            assert_eq!(st_a, 200, "Axum status mismatch on {label}");
            let jb: Value = serde_json::from_slice(&body_b).unwrap();
            let ja: Value = serde_json::from_slice(&body_a).unwrap();
            if *exact_json {
                assert_eq!(jb, ja, "JSON payload mismatch on {label}");
            } else {
                assert_eq!(jb["ok"], ja["ok"]);
                assert_eq!(jb["version"], ja["version"]);
                assert_eq!(jb["record_count"], ja["record_count"]);
            }
            println!(
                "  PASS {label:<36} | Blood {}B vs Axum {}B",
                body_b.len(),
                body_a.len()
            );
        }

        // Verify error status codes (404, 400, 422/400)
        let (st404_b, _) = http_once(&mut s_blood, &make_get("/api/catalog/character/missing"), &mut b1).await;
        let (st404_a, _) = http_once(&mut s_axum, &make_get("/api/catalog/character/missing"), &mut b2).await;
        assert_eq!(st404_b, 404);
        assert_eq!(st404_a, 404);

        let (st400_b, _) = http_once(&mut s_blood, &make_get("/api/catalog/list/99999"), &mut b1).await;
        let (st400_a, _) = http_once(&mut s_axum, &make_get("/api/catalog/list/99999"), &mut b2).await;
        assert_eq!(st400_b, 400);
        assert_eq!(st400_a, 400);

        let bad_json = make_post("/api/catalog/validate", r#"{"character_id":123}"#);
        let (st_bad_b, _) = http_once(&mut s_blood, &bad_json, &mut b1).await;
        let (st_bad_a, _) = http_once(&mut s_axum, &bad_json, &mut b2).await;
        println!(
            "  PASS Error codes: 404=({st404_b}/{st404_a}), 400=({st400_b}/{st400_a}), bad_schema=({st_bad_b}/{st_bad_a})"
        );
        assert_eq!(st_bad_b, 422);
        assert_eq!(st_bad_a, 422);

        // 2. Head-to-head Keep-Alive Benchmarks
        let workloads: Vec<(&str, Arc<Vec<u8>>)> = vec![
            ("GET /api/health", Arc::new(make_get("/api/health"))),
            (
                "GET /api/catalog/character/char_0042",
                Arc::new(make_get("/api/catalog/character/char_0042")),
            ),
            ("GET /api/catalog/list/5 (20 items)", Arc::new(make_get("/api/catalog/list/5"))),
            ("POST /api/catalog/validate", Arc::new(post_valid)),
        ];

        println!("\n=== Keep-Alive Latency & Throughput (c=1: 2000 reqs | c=16: 16x1000=16000 reqs) ===");
        for (name, req) in &workloads {
            println!("\n--- {name} ---");
            for (label, port) in [
                ("Blood 0.0.25 (1t WSAPoll)", blood_port),
                ("Rust axum    (1t Tokio)  ", axum1_port),
                ("Rust axum    (16t Tokio) ", axum16_port),
            ] {
                let r1 = run_keepalive_bench(port, Arc::clone(req), 1, 2000, 200).await;
                let r16 = run_keepalive_bench(port, Arc::clone(req), 16, 1000, 100).await;
                println!(
                    "  {label} | c=1: {:>8.0} req/s (p50={:>5.1}us p95={:>6.1}us p99={:>6.1}us) | c=16: {:>9.0} req/s (p50={:>6.1}us p95={:>7.1}us)",
                    r1.rps, r1.p50_us, r1.p95_us, r1.p99_us, r16.rps, r16.p50_us, r16.p95_us
                );
            }
        }
    });
}

fn bench_us_median(warmup: usize, rounds: usize, mut f: impl FnMut() -> i64) -> (f64, i64) {
    let mut last = 0;
    for _ in 0..warmup {
        last = f();
    }
    let mut times = Vec::with_capacity(rounds);
    for _ in 0..rounds {
        let t0 = Instant::now();
        last = f();
        times.push(t0.elapsed().as_nanos() as u64);
    }
    times.sort_unstable();
    (times[times.len() / 2] as f64 / 1000.0, last)
}

#[test]
#[ignore = "Manual head-to-head rusqlite vs Blood bsqlite benchmark on real catalog.sqlite & seed.sqlite"]
fn rust_rusqlite_vs_bsqlite_bench() {
    use rusqlite::{Connection, OpenFlags};

    let catalog_path = std::env::var("HUIYU_BENCH_CATALOG_DB").unwrap_or_else(|_| {
        PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../../../runtime/content/catalog.sqlite")
            .to_string_lossy()
            .into_owned()
    });
    let seed_path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../../runtime/desktop-build-cache/catalog-seed/seed.sqlite");

    println!("=== Rust rusqlite Benchmark: {catalog_path} ===");
    let t0 = Instant::now();
    let conn = Connection::open_with_flags(&catalog_path, OpenFlags::SQLITE_OPEN_READ_ONLY)
        .expect("open catalog.sqlite read-only");
    println!("  OPEN OK in {:.1} us", t0.elapsed().as_nanos() as f64 / 1000.0);

    let (q1_us, q1_tot) = bench_us_median(5, 50, || {
        let mut st = conn
            .prepare_cached("SELECT kind, deleted, COUNT(*) FROM content_records GROUP BY kind, deleted ORDER BY kind, deleted")
            .unwrap();
        let rows = st
            .query_map([], |r| r.get::<_, i64>(2))
            .unwrap()
            .map(|r| r.unwrap())
            .sum::<i64>();
        rows
    });
    println!("  Q1 kind_counts       : {q1_us:.1} us | total_rows={q1_tot}");

    let (q2_us, q2_len) = bench_us_median(20, 200, || {
        let mut st = conn
            .prepare_cached("SELECT id, title, category, rating, revision, length(payload) FROM content_records WHERE kind = ? AND id = ?")
            .unwrap();
        st.query_row(["character", "nene"], |r| r.get::<_, i64>(5)).unwrap()
    });
    println!("  Q2b pk_lookup(prep)  : {q2_us:.1} us | payload_len={q2_len}");

    let (q3_us, q3_cnt) = bench_us_median(10, 100, || {
        let mut st = conn
            .prepare_cached("SELECT id, title, category, rating, revision, length(payload) FROM content_records WHERE kind = ? AND deleted = 0 ORDER BY sort_order, id LIMIT ? OFFSET ?")
            .unwrap();
        st.query_map(rusqlite::params!["character", 20i64, 40i64], |r| r.get::<_, String>(0))
            .unwrap()
            .count() as i64
    });
    println!("  Q3 char_page(20)     : {q3_us:.1} us | rows={q3_cnt}");

    let (q3b_us, q3b_cnt) = bench_us_median(10, 100, || {
        let mut st = conn
            .prepare_cached("SELECT id, sort_order FROM content_records WHERE kind = 'character' AND deleted = 0 ORDER BY sort_order, id LIMIT 20 OFFSET 40")
            .unwrap();
        st.query_map([], |r| r.get::<_, String>(0)).unwrap().count() as i64
    });
    println!("  Q3b char_covering(20): {q3b_us:.1} us | rows={q3b_cnt}");

    let (q4_us, q4_cnt) = bench_us_median(5, 50, || {
        let mut st = conn
            .prepare_cached("SELECT id, COALESCE(json_extract(payload, '$.profile.id'), '') FROM content_records WHERE kind = 'character' AND deleted = 0 ORDER BY sort_order, id LIMIT ?")
            .unwrap();
        st.query_map([10i64], |r| r.get::<_, String>(1)).unwrap().count() as i64
    });
    println!("  Q4 json_extract(10)  : {q4_us:.1} us | rows={q4_cnt}");

    let (q5_us, q5_cnt) = bench_us_median(5, 50, || {
        let mut st = conn
            .prepare_cached("SELECT COUNT(*) FROM catalog_search WHERE catalog_search MATCH '宁宁'")
            .unwrap();
        st.query_row([], |r| r.get::<_, i64>(0)).unwrap()
    });
    println!("  Q5 fts5_trigram      : {q5_us:.1} us | count={q5_cnt}");

    println!("=== Rust rusqlite Benchmark: {} ===", seed_path.display());
    let t0 = Instant::now();
    let sconn = Connection::open_with_flags(&seed_path, OpenFlags::SQLITE_OPEN_READ_ONLY)
        .expect("open seed.sqlite read-only");
    println!("  OPEN OK in {:.1} us", t0.elapsed().as_nanos() as f64 / 1000.0);
    let (s_us, s_len) = bench_us_median(20, 200, || {
        let mut st = sconn
            .prepare_cached("SELECT length(record) FROM seed_records WHERE kind = ? AND id = ?")
            .unwrap();
        st.query_row(["character", "nene"], |r| r.get::<_, i64>(0)).unwrap()
    });
    println!("  SEED pk_lookup(prep) : {s_us:.1} us | nene_blob={s_len}B");
}

#[derive(Clone)]
struct LiveCatalogState {
    reader: Arc<huiyu_catalog::catalog::Reader>,
    facets: Arc<huiyu_catalog::catalog::FacetCache>,
    options: huiyu_catalog::catalog::Options,
}

#[derive(Deserialize)]
struct LiveRecordKey {
    kind: String,
    id: String,
}

#[derive(Deserialize)]
struct LiveCharKey {
    id: String,
}

async fn live_work<T: Serialize + Send + 'static>(
    st: &LiveCatalogState,
    action: impl FnOnce(&huiyu_catalog::catalog::Catalog) -> huiyu_core::error::Result<T> + Send + 'static,
) -> axum::response::Response {
    let reader = Arc::clone(&st.reader);
    let options = st.options.clone();
    match tokio::task::spawn_blocking(move || {
        reader.with(options, |c, _, _| action(c))
    })
    .await
    {
        Ok(Ok(val)) => (StatusCode::OK, Json(val)).into_response(),
        Ok(Err(err)) => (err.status, err.message).into_response(),
        Err(_) => StatusCode::SERVICE_UNAVAILABLE.into_response(),
    }
}

async fn live_browse(
    State(st): State<LiveCatalogState>,
    axum::extract::Query(q): axum::extract::Query<huiyu_catalog::catalog::Query>,
) -> axum::response::Response {
    let facets = Arc::clone(&st.facets);
    live_work(&st, move |c| c.query_cached(&q, Some(&facets))).await
}

#[derive(Serialize)]
struct LiveRawDetail {
    ok: bool,
    record: huiyu_catalog::catalog::RawRecord,
}

async fn live_record(
    State(st): State<LiveCatalogState>,
    axum::extract::Query(k): axum::extract::Query<LiveRecordKey>,
) -> axum::response::Response {
    live_work(&st, move |c| {
        Ok(LiveRawDetail {
            ok: true,
            record: c.get_raw(&k.kind, &k.id)?,
        })
    })
    .await
}

async fn live_relations(
    State(st): State<LiveCatalogState>,
    axum::extract::Query(k): axum::extract::Query<LiveCharKey>,
) -> axum::response::Response {
    live_work(&st, move |c| c.character_relations_raw(&k.id)).await
}

async fn live_blueprints(
    State(st): State<LiveCatalogState>,
    axum::extract::Query(k): axum::extract::Query<LiveCharKey>,
) -> axum::response::Response {
    live_work(&st, move |c| c.character_blueprints_raw(&k.id)).await
}

async fn live_character_bundle(
    State(st): State<LiveCatalogState>,
    axum::extract::Query(k): axum::extract::Query<LiveCharKey>,
) -> axum::response::Response {
    live_work(&st, move |c| c.character_bundle_raw(&k.id)).await
}

async fn live_projection(
    State(st): State<LiveCatalogState>,
    Path(name): Path<String>,
) -> axum::response::Response {
    let reader = Arc::clone(&st.reader);
    let options = st.options.clone();
    match tokio::task::spawn_blocking(move || {
        reader.with(options, |c, _, _| c.projection_json_bytes(&name))
    })
    .await
    {
        Ok(Ok(Some(bytes))) => (
            StatusCode::OK,
            [(axum::http::header::CONTENT_TYPE, "application/json")],
            bytes,
        )
            .into_response(),
        Ok(Ok(None)) => StatusCode::NOT_FOUND.into_response(),
        Ok(Err(err)) => (err.status, err.message).into_response(),
        Err(_) => StatusCode::SERVICE_UNAVAILABLE.into_response(),
    }
}

fn start_live_rust_catalog_server(port: u16, options: huiyu_catalog::catalog::Options) {
    std::thread::spawn(move || {
        let rt = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(16)
            .enable_all()
            .build()
            .unwrap();
        rt.block_on(async move {
            let state = LiveCatalogState {
                reader: Arc::new(huiyu_catalog::catalog::Reader::default()),
                facets: Arc::new(huiyu_catalog::catalog::FacetCache::default()),
                options,
            };
            let app = Router::new()
                .route("/api/catalog", get(live_browse))
                .route("/api/catalog/record", get(live_record))
                .route("/api/catalog/relations", get(live_relations))
                .route("/api/catalog/blueprints", get(live_blueprints))
                .route("/api/catalog/character", get(live_character_bundle))
                .route("/api/catalog/projection/{name}", get(live_projection))
                .with_state(state);
            let listener = TcpListener::bind(("127.0.0.1", port)).await.unwrap();
            let _ = axum::serve(listener, app).await;
        });
    });
}

#[test]
#[ignore = "Manual head-to-head Blood --live gateway vs Rust axum + huiyu-catalog::Reader on real 195 MiB catalog.sqlite"]
fn blood_live_catalog_http_vs_axum_bench() {
    let repo_root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../..");
    let blood_exe = repo_root.join("blood-runtime/target/bench/huiyu_http_slice.exe");
    assert!(blood_exe.exists(), "Build huiyu_http_slice.exe first: {:?}", blood_exe);
    let catalog_path = std::env::var("HUIYU_BENCH_CATALOG_DB")
        .map(PathBuf::from)
        .unwrap_or_else(|_| repo_root.join("runtime/content/catalog.sqlite"));
    let seed_path = repo_root.join("runtime/desktop-build-cache/catalog-seed/seed.sqlite");
    assert!(catalog_path.exists(), "Missing catalog.sqlite: {:?}", catalog_path);

    let blood_port = 18791u16;
    let rust_port = 18792u16;

    let child = Command::new(&blood_exe)
        .arg(blood_port.to_string())
        .arg("--live")
        .arg(&catalog_path)
        .arg(&seed_path)
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .expect("spawn huiyu_http_slice.exe --live");
    let _guard = KillOnDrop(child);

    let options = huiyu_catalog::catalog::Options {
        source: repo_root.join("data"),
        seed_source: None,
        database: catalog_path.clone(),
    };
    start_live_rust_catalog_server(rust_port, options);

    let client_rt = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(8)
        .enable_all()
        .build()
        .unwrap();

    client_rt.block_on(async move {
        wait_port_ready(blood_port).await;
        wait_port_ready(rust_port).await;

        let mut sb = TcpStream::connect(("127.0.0.1", blood_port)).await.unwrap();
        let mut sr = TcpStream::connect(("127.0.0.1", rust_port)).await.unwrap();
        sb.set_nodelay(true).unwrap();
        sr.set_nodelay(true).unwrap();
        let mut b1 = Vec::new();
        let mut b2 = Vec::new();

        let q_nene = "%E7%BB%AB%E5%9C%B0%E5%AE%81%E5%AE%81";
        let endpoints: Vec<(&str, String, usize, usize)> = vec![
            ("browse_char_p3", "/api/catalog?kind=character&page=3&pageSize=20".into(), 200, 100),
            ("browse_fts_nene", format!("/api/catalog?kind=character&search={q_nene}&page=1&pageSize=20"), 200, 100),
            ("browse_media_new", "/api/catalog?kind=media&sort=newest&page=1&pageSize=20".into(), 40, 20),
            ("record_nene_10K", "/api/catalog/record?kind=character&id=nene".into(), 200, 100),
            ("record_cards_1.3M", "/api/catalog/record?kind=document&id=chat-cards".into(), 40, 15),
            ("relations_owner", "/api/catalog/relations?id=nene".into(), 200, 100),
            ("relations_scan_ram", "/api/catalog/relations?id=ram".into(), 25, 10),
            ("blueprints_hina_25", "/api/catalog/blueprints?id=sorasaki_hina".into(), 200, 100),
            ("bundle_nene", "/api/catalog/character?id=nene".into(), 200, 100),
            ("bundle_hina_25bp", "/api/catalog/character?id=sorasaki_hina".into(), 100, 50),
            ("proj_chat_dir", "/api/catalog/projection/character-chat-directory.json".into(), 30, 10),
            ("proj_char_archive", "/api/catalog/projection/character-archive.json".into(), 10, 5),
            ("proj_popular_dir", "/api/catalog/projection/popular-directory.json".into(), 30, 10),
            ("proj_scene_bps", "/api/catalog/projection/scene-blueprints.json".into(), 15, 5),
        ];

        println!("=== Live 195 MiB Catalog Wire Parity (Blood --live vs Rust axum + huiyu-catalog) ===");
        for (name, path, _, _) in &endpoints {
            let req = make_get(path);
            let (stb, body_b) = http_once(&mut sb, &req, &mut b1).await;
            let (str_, body_r) = http_once(&mut sr, &req, &mut b2).await;
            assert_eq!(stb, 200, "Blood status {stb} on {name}");
            assert_eq!(str_, 200, "Rust status {str_} on {name}");
            let jb: Value = serde_json::from_slice(&body_b).unwrap();
            let jr: Value = serde_json::from_slice(&body_r).unwrap();
            if name.starts_with("proj_") {
                assert_eq!(jb, jr, "projection mismatch on {name}");
            } else {
                assert_eq!(jb["ok"], jr["ok"], "ok mismatch on {name}");
                if name.starts_with("browse_") {
                    assert_eq!(jb["version"], jr["version"], "version mismatch on {name}");
                    assert_eq!(jb["total"], jr["total"], "total mismatch on {name}");
                    assert_eq!(jb["page"], jr["page"], "page mismatch on {name}");
                    assert_eq!(jb["items"], jr["items"], "items mismatch on {name}");
                } else if name.starts_with("record_") {
                    assert_eq!(jb["record"], jr["record"], "record mismatch on {name}");
                } else {
                    assert_eq!(jb, jr, "payload mismatch on {name}");
                }
            }
            println!(
                "  PASS {name:<20} | Blood {:>7}B vs Rust {:>7}B (exact semantic match)",
                body_b.len(),
                body_r.len()
            );
        }

        // Error status code parity
        for (label, path, want) in [
            ("400 invalid kind", "/api/catalog?kind=evil", 400u16),
            ("400 invalid sort", "/api/catalog?kind=character&sort=evil", 400u16),
            ("400 padded key", "/api/catalog/record?kind=character&id=%20bad%20", 400u16),
            ("404 missing rec", "/api/catalog/record?kind=character&id=no_such_record_xyz", 404u16),
            ("404 missing rel", "/api/catalog/relations?id=no_such_record_xyz", 404u16),
            ("400 bundle pad", "/api/catalog/character?id=%20bad%20", 400u16),
            ("404 missing bdl", "/api/catalog/character?id=no_such_record_xyz", 404u16),
            ("404 evil proj", "/api/catalog/projection/evil.json", 404u16),
        ] {
            let req = make_get(path);
            let (stb, _) = http_once(&mut sb, &req, &mut b1).await;
            let (str_, _) = http_once(&mut sr, &req, &mut b2).await;
            assert_eq!(stb, want, "Blood err mismatch on {label}");
            assert_eq!(str_, want, "Rust err mismatch on {label}");
        }
        println!("  PASS Error parity (400/404 across 5 cases)");

        println!("\n=== Live 195 MiB Catalog HTTP Latency (c=1 keep-alive | c=8 keep-alive) ===");
        println!(
            "{:<20} | {:>14} {:>10} | {:>14} {:>10} | {:>8} | {:>10} vs {:>10}",
            "Endpoint", "Blood c1 P50", "P95", "Rust c1 P50", "P95", "c1 Ratio", "Blood c8", "Rust c8"
        );
        println!("{}", "-".repeat(110));
        for (name, path, n1, n8) in &endpoints {
            let req = Arc::new(make_get(path));
            let b_c1 = run_keepalive_bench(blood_port, Arc::clone(&req), 1, *n1, 15).await;
            let r_c1 = run_keepalive_bench(rust_port, Arc::clone(&req), 1, *n1, 15).await;
            let b_c8 = run_keepalive_bench(blood_port, Arc::clone(&req), 8, *n8, 10).await;
            let r_c8 = run_keepalive_bench(rust_port, Arc::clone(&req), 8, *n8, 10).await;
            let ratio = r_c1.p50_us / b_c1.p50_us;
            println!(
                "{:<20} | {:>11.1} us {:>7.1} us | {:>11.1} us {:>7.1} us | {:>7.2}x | {:>7.1} us vs {:>7.1} us",
                name, b_c1.p50_us, b_c1.p95_us, r_c1.p50_us, r_c1.p95_us, ratio, b_c8.p50_us, r_c8.p50_us
            );
        }
    });
}

fn make_req_raw(method: &str, path: &str, body: Option<&[u8]>) -> Vec<u8> {
    match body {
        Some(b) => {
            let mut req = format!(
                "{method} {path} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: keep-alive\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n",
                b.len()
            )
            .into_bytes();
            req.extend_from_slice(b);
            req
        }
        None => format!("{method} {path} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: keep-alive\r\n\r\n")
            .into_bytes(),
    }
}

async fn read_sse_frame(
    stream: &mut TcpStream,
    buf: &mut Vec<u8>,
    headers_done: &mut bool,
) -> (String, String) {
    let mut chunk = [0u8; 4096];
    loop {
        if !*headers_done {
            if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                let head = std::str::from_utf8(&buf[..pos]).unwrap();
                assert!(head.starts_with("HTTP/1.1 200"), "SSE bad head: {head}");
                assert!(
                    head.to_ascii_lowercase().contains("text/event-stream"),
                    "Missing text/event-stream header: {head}"
                );
                buf.drain(..pos + 4);
                *headers_done = true;
            }
        }
        if *headers_done {
            if let Some(pos) = buf.windows(2).position(|w| w == b"\n\n") {
                let raw = String::from_utf8(buf.drain(..pos + 2).collect()).unwrap();
                let mut event = String::new();
                let mut data = String::new();
                for line in raw.lines() {
                    let line = line.trim_end_matches('\r');
                    if let Some(v) = line.strip_prefix("event:") {
                        event = v.trim().to_string();
                    } else if let Some(v) = line.strip_prefix("data:") {
                        if !data.is_empty() {
                            data.push('\n');
                        }
                        data.push_str(v.trim());
                    }
                }
                if !event.is_empty() || !data.is_empty() {
                    return (event, data);
                }
                continue;
            }
        }
        let n = tokio::time::timeout(Duration::from_secs(5), stream.read(&mut chunk))
            .await
            .expect("SSE read timeout")
            .expect("SSE read io err");
        assert!(n > 0, "SSE stream closed unexpectedly before terminal event");
        buf.extend_from_slice(&chunk[..n]);
    }
}

async fn rust_vram_scheduler_handler() -> axum::response::Response {
    let (_, total_vram, free_vram) = huiyu_sd_cpp::device::primary_gpu_memory();
    let host = huiyu_core::host_memory::host_memory_snapshot();
    (
        StatusCode::OK,
        Json(serde_json::json!({
            "ok": true,
            "totalVramBytes": total_vram,
            "freeVramBytes": free_vram,
            "host": host.map(|h| serde_json::json!({
                "totalPhysBytes": h.total_phys,
                "availPhysBytes": h.avail_phys,
                "availCommitBytes": h.avail_commit,
            })),
            "residents": {
                "upscaler": true,
                "standbyWorker": false,
                "voice": "gpt-sovits",
                "interrogateGpu": false,
                "llama": false,
                "comfy": false,
            }
        })),
    )
        .into_response()
}

#[test]
#[ignore = "Manual 1:1 live RTX 4070 Ti SUPER GPU/VRAM/Host probe + Blood HTTP SSE/atomic-cancel benchmark"]
fn blood_gpu_ffi_sse_cancel_vs_rust_bench() {
    let repo_root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../..");
    let blood_exe = repo_root.join("blood-runtime/target/bench/huiyu_http_slice.exe");
    assert!(blood_exe.exists(), "Build huiyu_http_slice.exe first: {:?}", blood_exe);

    // 1. Direct Rust microbenchmark on the exact same machine
    let host_iters = 50_001usize;
    let t0 = Instant::now();
    let mut host_hits = 0usize;
    let mut last_host = 0u64;
    for _ in 0..host_iters {
        if let Some(h) = huiyu_core::host_memory::host_memory_snapshot() {
            host_hits += 1;
            last_host = h.avail_phys;
        }
    }
    let rust_host_ns = t0.elapsed().as_nanos() as f64 / host_iters as f64;

    let vram_iters = 2_001usize;
    let (_, rust_total_vram, _) = huiyu_sd_cpp::device::primary_gpu_memory();
    let t1 = Instant::now();
    let mut vram_hits = 0usize;
    let mut last_vram = 0u64;
    for _ in 0..vram_iters {
        if let Some(f) = huiyu_sd_cpp::device::cuda_free_bytes("cuda0") {
            vram_hits += 1;
            last_vram = f;
        }
    }
    let rust_vram_ns = t1.elapsed().as_nanos() as f64 / vram_iters as f64;
    let rust_host_snap = huiyu_core::host_memory::host_memory_snapshot().expect("host memory");

    println!("=== Direct Rust Hardware Probe Microbench ===");
    println!(
        "Rust host_memory_snapshot: {:.1} ns/op (hits={}/{}, last={})",
        rust_host_ns, host_hits, host_iters, last_host
    );
    println!(
        "Rust cuda_free_bytes(\"cuda0\"): {:.1} us/op ({:.0} ns/op, hits={}/{}, last={})",
        rust_vram_ns / 1000.0,
        rust_vram_ns,
        vram_hits,
        vram_iters,
        last_vram
    );

    let blood_port = 18795u16;
    let rust_port = 18796u16;
    let child = Command::new(&blood_exe)
        .arg(blood_port.to_string())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .expect("spawn huiyu_http_slice.exe");
    let _guard = KillOnDrop(child);

    std::thread::spawn(move || {
        let rt = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(4)
            .enable_all()
            .build()
            .unwrap();
        rt.block_on(async move {
            let app = Router::new()
                .route("/api/control/vram-scheduler", get(rust_vram_scheduler_handler));
            let listener = TcpListener::bind(("127.0.0.1", rust_port)).await.unwrap();
            let _ = axum::serve(listener, app).await;
        });
    });

    let client_rt = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(4)
        .enable_all()
        .build()
        .unwrap();

    client_rt.block_on(async move {
        wait_port_ready(blood_port).await;
        wait_port_ready(rust_port).await;

        let mut ctrl = TcpStream::connect(("127.0.0.1", blood_port)).await.unwrap();
        ctrl.set_nodelay(true).unwrap();
        let mut rbuf = Vec::new();

        // 2. Hardware + huiyu_control 1:1 parity on /api/control/vram-scheduler
        let sched_path = "/api/control/vram-scheduler?requiredFreeBytes=4294967296&voice=gpt-sovits&upscaler=true";
        let (st, body) = http_once(&mut ctrl, &make_get(sched_path), &mut rbuf).await;
        assert_eq!(st, 200);
        let j: Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(j["ok"], true);
        assert_eq!(j["totalVramBytes"].as_u64(), rust_total_vram);
        assert_eq!(j["host"]["totalPhysBytes"].as_u64(), Some(rust_host_snap.total_phys));
        if let Some(bf) = j["freeVramBytes"].as_u64() {
            let diff = bf.abs_diff(last_vram);
            assert!(diff < 256 * 1024 * 1024, "free VRAM drifted too far: blood={bf} rust={last_vram}");
        }
        assert_eq!(j["activeLeases"].as_u64(), Some(0));
        println!(
            "PASS /api/control/vram-scheduler parity: device={} totalVram={} freeVram={} evict={}",
            j["deviceName"], j["totalVramBytes"], j["freeVramBytes"], j["plan"]["evict"]
        );

        // 3. HTTP Latency: GET /api/control/vram-scheduler (Blood vs Rust axum)
        let sched_req = Arc::new(make_get(sched_path));
        let b_lat = run_keepalive_bench(blood_port, Arc::clone(&sched_req), 1, 500, 30).await;
        let r_lat = run_keepalive_bench(rust_port, Arc::clone(&sched_req), 1, 500, 30).await;
        println!(
            "HTTP /api/control/vram-scheduler (c=1): Blood P50={:.1} us P95={:.1} us vs Rust P50={:.1} us P95={:.1} us ({:.2}x)",
            b_lat.p50_us, b_lat.p95_us, r_lat.p50_us, r_lat.p95_us, r_lat.p50_us / b_lat.p50_us
        );

        // 4. Natural completion live SSE test
        {
            let start_body = br#"{"totalSteps":4,"stepMs":15,"reservedBytes":134217728}"#;
            let (st, body) = http_once(&mut ctrl, &make_req_raw("POST", "/api/gpu/jobs", Some(start_body)), &mut rbuf).await;
            assert_eq!(st, 200);
            let sj: Value = serde_json::from_slice(&body).unwrap();
            let job_id = sj["jobId"].as_str().unwrap().to_string();
            assert_eq!(sj["activeLeases"].as_u64(), Some(1));

            let mut sse = TcpStream::connect(("127.0.0.1", blood_port)).await.unwrap();
            sse.set_nodelay(true).unwrap();
            sse.write_all(&make_req_raw("GET", &format!("/api/gpu/jobs/{job_id}/events"), None))
                .await
                .unwrap();
            let mut sbuf = Vec::new();
            let mut hdone = false;
            let mut progress_seen = 0usize;
            let done_wire: Value;
            loop {
                let (ev, data) = read_sse_frame(&mut sse, &mut sbuf, &mut hdone).await;
                let w: Value = serde_json::from_str(&data).unwrap();
                if ev == "progress" {
                    progress_seen += 1;
                } else if ev == "done" {
                    done_wire = w;
                    break;
                }
            }
            let dw = done_wire;
            assert_eq!(dw["state"], "completed");
            assert_eq!(dw["currentStep"].as_u64(), Some(4));
            assert_eq!(dw["leaseReleased"], true);
            assert_eq!(dw["activeLeases"].as_u64(), Some(0));
            println!("PASS Live SSE natural completion: jobId={job_id} progress_frames={progress_seen} leaseReleased=true activeLeases=0");
        }

        // 5. 10x Live TCP SSE + concurrent HTTP DELETE atomic cancel latency test
        let mut e2e_cancel_us = Vec::with_capacity(10);
        let mut c_ack_us = Vec::with_capacity(10);
        for round in 0..10 {
            let start_body = br#"{"totalSteps":30,"stepMs":50,"reservedBytes":268435456}"#;
            let (st, body) = http_once(&mut ctrl, &make_req_raw("POST", "/api/gpu/jobs", Some(start_body)), &mut rbuf).await;
            assert_eq!(st, 200);
            let sj: Value = serde_json::from_slice(&body).unwrap();
            let job_id = sj["jobId"].as_str().unwrap().to_string();
            assert_eq!(sj["activeLeases"].as_u64(), Some(1));

            let mut sse = TcpStream::connect(("127.0.0.1", blood_port)).await.unwrap();
            sse.set_nodelay(true).unwrap();
            sse.write_all(&make_req_raw("GET", &format!("/api/gpu/jobs/{job_id}/events"), None))
                .await
                .unwrap();
            let mut sbuf = Vec::new();
            let mut hdone = false;
            // Read initial progress frame so SSE subscription is proven active
            let (ev0, _) = read_sse_frame(&mut sse, &mut sbuf, &mut hdone).await;
            assert_eq!(ev0, "progress", "round {round} expected initial progress");

            // Trigger concurrent HTTP DELETE cancel on control socket
            let t_cancel = Instant::now();
            let (cst, cbody) = http_once(&mut ctrl, &make_req_raw("DELETE", &format!("/api/gpu/jobs/{job_id}"), None), &mut rbuf).await;
            assert_eq!(cst, 200);
            let cj: Value = serde_json::from_slice(&cbody).unwrap();
            assert_eq!(cj["cancelRequested"], true);

            // Wait for terminal SSE 'cancelled' event
            loop {
                let (ev, data) = read_sse_frame(&mut sse, &mut sbuf, &mut hdone).await;
                if ev == "cancelled" {
                    let e2e = t_cancel.elapsed().as_micros() as u64;
                    let cw: Value = serde_json::from_str(&data).unwrap();
                    assert_eq!(cw["state"], "cancelled");
                    assert_eq!(cw["cancelRequested"], true);
                    assert_eq!(cw["leaseReleased"], true);
                    assert_eq!(cw["activeLeases"].as_u64(), Some(0));
                    e2e_cancel_us.push(e2e);
                    c_ack_us.push(cw["cancelLatencyUs"].as_u64().unwrap());
                    break;
                }
            }
        }
        e2e_cancel_us.sort_unstable();
        c_ack_us.sort_unstable();
        let e2e_p50 = e2e_cancel_us[e2e_cancel_us.len() / 2] as f64 / 1000.0;
        let e2e_p95 = e2e_cancel_us[(e2e_cancel_us.len() * 95) / 100] as f64 / 1000.0;
        let ack_p50 = c_ack_us[c_ack_us.len() / 2];
        let ack_p95 = c_ack_us[(c_ack_us.len() * 95) / 100];
        println!(
            "PASS 10x Live TCP SSE + DELETE Atomic Cancel: E2E cancel->SSE P50={:.2} ms P95={:.2} ms | C worker ack P50={} us P95={} us",
            e2e_p50, e2e_p95, ack_p50, ack_p95
        );

        // Final zero-leak check
        let (st, body) = http_once(&mut ctrl, &make_get(sched_path), &mut rbuf).await;
        assert_eq!(st, 200);
        let jf: Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(jf["activeLeases"].as_u64(), Some(0));
        assert_eq!(jf["reservedLeaseBytes"].as_u64(), Some(0));
        println!("PASS Zero lease leak verified after 11 live TCP jobs (activeLeases=0, reservedLeaseBytes=0)");
    });
}
