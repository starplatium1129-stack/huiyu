use super::*;
use futures_util::SinkExt;
use huiyu_storage::storage::Storage;
use serde::Deserialize;
use tokio::io::{AsyncRead, AsyncWrite};
use tokio_tungstenite::{
    WebSocketStream, connect_async_with_config,
    tungstenite::{
        Message as WsMessage,
        client::IntoClientRequest,
        http::header::{HeaderValue, USER_AGENT},
        protocol::WebSocketConfig,
    },
};
use tokio_util::sync::CancellationToken;

pub trait GatewayHost: Sync {
    fn report(
        &self,
        storage: &Storage,
        bot_id: &str,
        phase: &'static str,
        detail: Option<&'static str>,
    );
    fn can_pair(&self, storage: &Storage, bot_id: &str, kind: QqPairKind, code: &str) -> bool;
}

type GatewayResult<T> = std::result::Result<T, &'static str>;

const FRAME_LIMIT: usize = 1024 * 1024;
const GATEWAY_USER_AGENT: &str = "huiyu-qq-gateway/1";
const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(30);
const INITIAL_STARTUP_DEADLINE: Duration = Duration::from_secs(65);
const RECONNECT_STARTUP_DEADLINE: Duration = Duration::from_secs(75);
const CLOSE_TIMEOUT: Duration = Duration::from_secs(2);
const DEFAULT_HEARTBEAT_MS: u64 = 41_250;
const MIN_HEARTBEAT_MS: u64 = 10_000;
const MAX_HEARTBEAT_MS: u64 = 120_000;
const MIN_SILENCE_WATCHDOG_MS: u64 = 95_000;
const INVALID_SESSION_DELAY: Duration = Duration::from_secs(3);
const RATE_LIMIT_DELAY: Duration = Duration::from_secs(60);
const QUICK_DISCONNECT_THRESHOLD: Duration = Duration::from_secs(5);
const MAX_QUICK_DISCONNECTS: u32 = 3;
const GROUP_AND_C2C_INTENTS: u32 = 1 << 25;
const MAX_RECONNECT_ATTEMPTS: usize = 5;
const RECONNECT_DELAYS: [Duration; 6] = [
    Duration::from_secs(1),
    Duration::from_secs(2),
    Duration::from_secs(5),
    Duration::from_secs(10),
    Duration::from_secs(30),
    Duration::from_secs(60),
];

const OP_DISPATCH: u64 = 0;
const OP_HEARTBEAT: u64 = 1;
const OP_IDENTIFY: u64 = 2;
const OP_RESUME: u64 = 6;
const OP_RECONNECT: u64 = 7;
const OP_INVALID_SESSION: u64 = 9;
const OP_HELLO: u64 = 10;
const OP_HEARTBEAT_ACK: u64 = 11;

const STARTUP_TIMEOUT_ERROR: &str = "QQ 登录或重连超时，正在重连";
const HEARTBEAT_TIMEOUT_ERROR: &str = "QQ 连接心跳超时，正在自动重连";

#[derive(Clone, Debug, PartialEq, Eq)]
struct Session {
    session_id: String,
    last_seq: Option<u64>,
}

#[derive(Default)]
pub struct Resume {
    session: Option<Session>,
    bot_id: Option<String>,
    quick_disconnects: u32,
    pub connected: bool,
}

#[derive(Deserialize)]
struct GatewayPayload {
    op: u64,
    #[serde(default)]
    d: Value,
    #[serde(default)]
    s: Option<u64>,
    #[serde(default)]
    t: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum CloseDecision {
    Fatal(&'static str),
    ClearTokenError(&'static str),
    Reconnect {
        clear_session: bool,
        clear_token: bool,
        delay: Option<Duration>,
        detail: &'static str,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SessionOutcome {
    Cancelled,
    Fatal {
        detail: &'static str,
        became_online: bool,
    },
    Reconnect {
        delay: Option<Duration>,
        detail: &'static str,
        became_online: bool,
    },
}

pub async fn connect(
    app: &impl GatewayHost,
    storage: &Storage,
    bot_id: &str,
    api: &Api,
    inboxes: &Inboxes,
    resume: &mut Resume,
    cancel: &CancellationToken,
) -> GatewayResult<()> {
    let mut attempts: usize = 0;
    let mut is_reconnect = false;
    loop {
        if cancel.is_cancelled() {
            return Ok(());
        }
        let bootstrap = tokio::select! {
            _ = cancel.cancelled() => return Ok(()),
            result = async {
                let url = api.gateway_url().await?;
                let token = api.token().await?;
                Ok::<(String, String), ApiError>((url, token))
            } => result,
        };
        let (gateway_url, access_token) = match bootstrap {
            Ok(pair) => pair,
            Err(error) => {
                if error.code == "QQ_CREDENTIALS" {
                    return Err(disconnect_detail(4004));
                }
                let detail = CONNECTION_ERROR;
                if attempts >= MAX_RECONNECT_ATTEMPTS {
                    return Err(detail);
                }
                let wait = if error.code == "QQ_RATE_LIMIT" {
                    RATE_LIMIT_DELAY
                } else {
                    backoff_delay(attempts)
                };
                attempts += 1;
                is_reconnect = true;
                app.report(storage, bot_id, "connecting", Some(detail));
                if sleep_or_cancel(wait, cancel).await {
                    return Ok(());
                }
                continue;
            }
        };

        let ws = match open_socket(&gateway_url, cancel).await {
            Ok(Some(ws)) => ws,
            Ok(None) => return Ok(()),
            Err(detail) => {
                if attempts >= MAX_RECONNECT_ATTEMPTS {
                    return Err(detail);
                }
                let wait = backoff_delay(attempts);
                attempts += 1;
                is_reconnect = true;
                app.report(storage, bot_id, "connecting", Some(detail));
                if sleep_or_cancel(wait, cancel).await {
                    return Ok(());
                }
                continue;
            }
        };

        let startup_timeout = if is_reconnect {
            RECONNECT_STARTUP_DEADLINE
        } else {
            INITIAL_STARTUP_DEADLINE
        };
        let outcome = run_session(
            ws,
            bot_id,
            api,
            inboxes,
            resume,
            &access_token,
            startup_timeout,
            cancel,
            |phase, detail| app.report(storage, bot_id, phase, detail),
            |kind, code| app.can_pair(storage, bot_id, kind, code),
        )
        .await;

        match outcome {
            SessionOutcome::Cancelled => return Ok(()),
            SessionOutcome::Fatal { detail, .. } => return Err(detail),
            SessionOutcome::Reconnect {
                delay,
                detail,
                became_online,
            } => {
                if became_online {
                    attempts = 0;
                }
                if attempts >= MAX_RECONNECT_ATTEMPTS {
                    return Err(detail);
                }
                let wait = delay.unwrap_or_else(|| backoff_delay(attempts));
                attempts += 1;
                is_reconnect = true;
                if sleep_or_cancel(wait, cancel).await {
                    return Ok(());
                }
            }
        }
    }
}

async fn sleep_or_cancel(duration: Duration, cancel: &CancellationToken) -> bool {
    tokio::select! {
        _ = cancel.cancelled() => true,
        _ = tokio::time::sleep(duration) => false,
    }
}

fn backoff_delay(attempt: usize) -> Duration {
    RECONNECT_DELAYS[attempt.min(RECONNECT_DELAYS.len() - 1)]
}

async fn open_socket(
    url: &str,
    cancel: &CancellationToken,
) -> GatewayResult<Option<WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>>>
{
    let mut request = url.into_client_request().map_err(|_| CONNECTION_ERROR)?;
    request
        .headers_mut()
        .insert(USER_AGENT, HeaderValue::from_static(GATEWAY_USER_AGENT));
    let config = WebSocketConfig::default()
        .max_message_size(Some(FRAME_LIMIT))
        .max_frame_size(Some(FRAME_LIMIT));
    tokio::select! {
        _ = cancel.cancelled() => Ok(None),
        result = tokio::time::timeout(
            HANDSHAKE_TIMEOUT,
            connect_async_with_config(request, Some(config), false),
        ) => {
            let (ws, _) = result
                .map_err(|_| CONNECTION_ERROR)?
                .map_err(|_| CONNECTION_ERROR)?;
            Ok(Some(ws))
        }
    }
}

#[allow(clippy::too_many_arguments)]
async fn run_session<S>(
    mut ws: WebSocketStream<S>,
    bot_id: &str,
    api: &Api,
    inboxes: &Inboxes,
    resume: &mut Resume,
    access_token: &str,
    startup_timeout: Duration,
    cancel: &CancellationToken,
    mut report: impl FnMut(&'static str, Option<&'static str>),
    mut can_pair: impl FnMut(QqPairKind, &str) -> bool,
) -> SessionOutcome
where
    S: AsyncRead + AsyncWrite + Unpin,
{
    let opened_at = Instant::now();
    let mut startup_deadline = Some(opened_at + startup_timeout);
    let mut heartbeat_timer: Option<tokio::time::Interval> = None;
    let mut silence_timeout: Option<Duration> = None;
    let mut last_inbound_at = opened_at;
    let mut became_online = false;

    loop {
        tokio::select! {
            _ = cancel.cancelled() => {
                close_gracefully(&mut ws).await;
                return SessionOutcome::Cancelled;
            }
            _ = async { heartbeat_timer.as_mut().unwrap().tick().await }, if heartbeat_timer.is_some() => {
                let seq = resume.session.as_ref().and_then(|session| session.last_seq);
                let payload = heartbeat_payload(seq);
                if ws.send(WsMessage::Text(payload.to_string().into())).await.is_err() {
                    return finish_close(
                        1006,
                        opened_at.elapsed(),
                        became_online,
                        bot_id,
                        api,
                        resume,
                        &mut report,
                    ).await;
                }
            }
            _ = async { tokio::time::sleep_until(startup_deadline.unwrap()).await }, if startup_deadline.is_some() => {
                close_gracefully(&mut ws).await;
                if std::mem::take(&mut resume.connected) {
                    eprintln!("QQ WebSocket 登录或重连超时（{bot_id}），准备重连");
                }
                report("connecting", Some(STARTUP_TIMEOUT_ERROR));
                return SessionOutcome::Reconnect {
                    delay: None,
                    detail: STARTUP_TIMEOUT_ERROR,
                    became_online,
                };
            }
            _ = async { tokio::time::sleep_until(last_inbound_at + silence_timeout.unwrap()).await }, if silence_timeout.is_some() => {
                close_gracefully(&mut ws).await;
                if std::mem::take(&mut resume.connected) {
                    eprintln!("QQ WebSocket 心跳静默超时（{bot_id}），准备重连");
                }
                report("connecting", Some(HEARTBEAT_TIMEOUT_ERROR));
                return SessionOutcome::Reconnect {
                    delay: None,
                    detail: HEARTBEAT_TIMEOUT_ERROR,
                    became_online,
                };
            }
            incoming = ws.next() => {
                let message = match incoming {
                    Some(Ok(message)) => message,
                    Some(Err(_)) | None => {
                        return finish_close(
                            1006,
                            opened_at.elapsed(),
                            became_online,
                            bot_id,
                            api,
                            resume,
                            &mut report,
                        ).await;
                    }
                };
                match message {
                    WsMessage::Ping(data) => {
                        last_inbound_at = Instant::now();
                        if ws.send(WsMessage::Pong(data)).await.is_err() {
                            return finish_close(
                                1006,
                                opened_at.elapsed(),
                                became_online,
                                bot_id,
                                api,
                                resume,
                                &mut report,
                            ).await;
                        }
                    }
                    WsMessage::Pong(_) => {
                        last_inbound_at = Instant::now();
                    }
                    WsMessage::Close(frame) => {
                        let code = frame.map(|f| u16::from(f.code)).unwrap_or(1000);
                        return finish_close(
                            code,
                            opened_at.elapsed(),
                            became_online,
                            bot_id,
                            api,
                            resume,
                            &mut report,
                        ).await;
                    }
                    WsMessage::Frame(_) => {}
                    WsMessage::Text(text) => {
                        let Ok(payload) = serde_json::from_str::<GatewayPayload>(text.as_str()) else {
                            continue;
                        };
                        last_inbound_at = Instant::now();
                        if let Some(outcome) = handle_payload(
                            payload,
                            &mut ws,
                            bot_id,
                            api,
                            inboxes,
                            resume,
                            access_token,
                            opened_at,
                            &mut startup_deadline,
                            &mut heartbeat_timer,
                            &mut silence_timeout,
                            &mut became_online,
                            &mut report,
                            &mut can_pair,
                        ).await {
                            return outcome;
                        }
                    }
                    WsMessage::Binary(bytes) => {
                        let Ok(payload) = serde_json::from_slice::<GatewayPayload>(&bytes) else {
                            continue;
                        };
                        last_inbound_at = Instant::now();
                        if let Some(outcome) = handle_payload(
                            payload,
                            &mut ws,
                            bot_id,
                            api,
                            inboxes,
                            resume,
                            access_token,
                            opened_at,
                            &mut startup_deadline,
                            &mut heartbeat_timer,
                            &mut silence_timeout,
                            &mut became_online,
                            &mut report,
                            &mut can_pair,
                        ).await {
                            return outcome;
                        }
                    }
                }
            }
        }
    }
}

#[allow(clippy::too_many_arguments)]
async fn handle_payload<S>(
    payload: GatewayPayload,
    ws: &mut WebSocketStream<S>,
    bot_id: &str,
    api: &Api,
    inboxes: &Inboxes,
    resume: &mut Resume,
    access_token: &str,
    opened_at: Instant,
    startup_deadline: &mut Option<Instant>,
    heartbeat_timer: &mut Option<tokio::time::Interval>,
    silence_timeout: &mut Option<Duration>,
    became_online: &mut bool,
    report: &mut impl FnMut(&'static str, Option<&'static str>),
    can_pair: &mut impl FnMut(QqPairKind, &str) -> bool,
) -> Option<SessionOutcome>
where
    S: AsyncRead + AsyncWrite + Unpin,
{
    match payload.op {
        OP_HELLO => {
            let interval_ms = clamp_heartbeat_interval_ms(&payload.d);
            let interval = Duration::from_millis(interval_ms);
            let mut timer = tokio::time::interval_at(Instant::now() + interval, interval);
            timer.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            *heartbeat_timer = Some(timer);
            *silence_timeout = Some(silence_watchdog_duration(interval_ms));
            let auth = auth_payload(resume.session.as_ref(), access_token);
            if ws
                .send(WsMessage::Text(auth.to_string().into()))
                .await
                .is_err()
            {
                return Some(
                    finish_close(
                        1006,
                        opened_at.elapsed(),
                        *became_online,
                        bot_id,
                        api,
                        resume,
                        report,
                    )
                    .await,
                );
            }
            None
        }
        OP_HEARTBEAT_ACK => None,
        OP_DISPATCH => {
            let event_type = payload.t.as_deref().unwrap_or("");
            match event_type {
                "READY" => {
                    let Some(session_id) = payload.d["session_id"]
                        .as_str()
                        .filter(|id| !id.is_empty())
                    else {
                        close_gracefully(ws).await;
                        report("connecting", Some(CONNECTION_ERROR));
                        return Some(SessionOutcome::Reconnect {
                            delay: None,
                            detail: CONNECTION_ERROR,
                            became_online: *became_online,
                        });
                    };
                    resume.session = Some(Session {
                        session_id: session_id.to_owned(),
                        last_seq: payload.s,
                    });
                    resume.bot_id = open_id(&payload.d["user"]["id"]).map(str::to_owned);
                    *startup_deadline = None;
                    *became_online = true;
                    report("online", None);
                    if !resume.connected {
                        resume.connected = true;
                        eprintln!("QQ WebSocket 已连接（{bot_id}，原生 Rust）");
                    }
                    None
                }
                "RESUMED" => {
                    advance_seq(resume, payload.s);
                    *startup_deadline = None;
                    *became_online = true;
                    report("online", None);
                    if !resume.connected {
                        resume.connected = true;
                        eprintln!("QQ WebSocket 已恢复连接（{bot_id}，原生 Rust）");
                    }
                    None
                }
                "GROUP_AT_MESSAGE_CREATE" | "GROUP_MESSAGE_CREATE" | "C2C_MESSAGE_CREATE" => {
                    // Preserve replay-on-full-queue guarantee: queue before advancing last_seq.
                    if let Err(detail) = queue_message(
                        event_type,
                        &payload.d,
                        payload.s,
                        resume.bot_id.as_deref(),
                        inboxes,
                        api,
                        |kind, code| can_pair(kind, code),
                    ) {
                        close_gracefully(ws).await;
                        return Some(SessionOutcome::Fatal {
                            detail,
                            became_online: *became_online,
                        });
                    }
                    advance_seq(resume, payload.s);
                    None
                }
                _ => {
                    advance_seq(resume, payload.s);
                    None
                }
            }
        }
        OP_RECONNECT => {
            close_gracefully(ws).await;
            if std::mem::take(&mut resume.connected) {
                eprintln!("QQ WebSocket 收到重连指令（{bot_id}），准备恢复会话");
            }
            report("connecting", Some(CONNECTION_ERROR));
            Some(SessionOutcome::Reconnect {
                delay: None,
                detail: CONNECTION_ERROR,
                became_online: *became_online,
            })
        }
        OP_INVALID_SESSION => {
            let resumable = payload.d.as_bool().unwrap_or(false);
            if !resumable {
                resume.session = None;
                api.clear_token().await;
            }
            close_gracefully(ws).await;
            if std::mem::take(&mut resume.connected) {
                eprintln!(
                    "QQ WebSocket 会话失效（{bot_id}，resumable={resumable}），{} 秒后重连",
                    INVALID_SESSION_DELAY.as_secs()
                );
            }
            report("connecting", Some(CONNECTION_ERROR));
            Some(SessionOutcome::Reconnect {
                delay: Some(INVALID_SESSION_DELAY),
                detail: CONNECTION_ERROR,
                became_online: *became_online,
            })
        }
        _ => None,
    }
}

async fn finish_close(
    code: u16,
    connected_for: Duration,
    became_online: bool,
    bot_id: &str,
    api: &Api,
    resume: &mut Resume,
    report: &mut impl FnMut(&'static str, Option<&'static str>),
) -> SessionOutcome {
    if std::mem::take(&mut resume.connected) {
        eprintln!("QQ WebSocket 断开（{bot_id}，code={code}）");
    }
    match classify_close(code, connected_for, &mut resume.quick_disconnects) {
        CloseDecision::Fatal(detail) => SessionOutcome::Fatal {
            detail,
            became_online,
        },
        CloseDecision::ClearTokenError(detail) => {
            api.clear_token().await;
            SessionOutcome::Fatal {
                detail,
                became_online,
            }
        }
        CloseDecision::Reconnect {
            clear_session,
            clear_token,
            delay,
            detail,
        } => {
            if clear_session {
                resume.session = None;
            }
            if clear_token {
                api.clear_token().await;
            }
            report("connecting", Some(detail));
            SessionOutcome::Reconnect {
                delay,
                detail,
                became_online,
            }
        }
    }
}

async fn close_gracefully<S>(ws: &mut WebSocketStream<S>)
where
    S: AsyncRead + AsyncWrite + Unpin,
{
    let _ = tokio::time::timeout(CLOSE_TIMEOUT, ws.close(None)).await;
}

fn advance_seq(resume: &mut Resume, seq: Option<u64>) {
    if let (Some(session), Some(seq)) = (&mut resume.session, seq)
        && session.last_seq.is_none_or(|prev| seq > prev)
    {
        session.last_seq = Some(seq);
    }
}

fn clamp_heartbeat_interval_ms(data: &Value) -> u64 {
    let raw = data["heartbeat_interval"].as_u64().or_else(|| {
        data["heartbeat_interval"]
            .as_f64()
            .filter(|v| v.is_finite() && *v > 0.0)
            .map(|v| v as u64)
    });
    match raw {
        Some(ms) if ms > 0 => ms.clamp(MIN_HEARTBEAT_MS, MAX_HEARTBEAT_MS),
        _ => DEFAULT_HEARTBEAT_MS,
    }
}

fn silence_watchdog_duration(heartbeat_ms: u64) -> Duration {
    Duration::from_millis(
        heartbeat_ms
            .saturating_mul(2)
            .saturating_add(15_000)
            .max(MIN_SILENCE_WATCHDOG_MS),
    )
}

fn auth_payload(session: Option<&Session>, access_token: &str) -> Value {
    let token = format!("QQBot {access_token}");
    if let Some(Session {
        session_id,
        last_seq: Some(seq),
    }) = session
        && !session_id.is_empty()
    {
        json!({
            "op": OP_RESUME,
            "d": {
                "token": token,
                "session_id": session_id,
                "seq": seq,
            }
        })
    } else {
        json!({
            "op": OP_IDENTIFY,
            "d": {
                "token": token,
                "intents": GROUP_AND_C2C_INTENTS,
                "shard": [0, 1],
            }
        })
    }
}

fn heartbeat_payload(last_seq: Option<u64>) -> Value {
    json!({ "op": OP_HEARTBEAT, "d": last_seq })
}

fn classify_close(code: u16, connected_for: Duration, quick_disconnects: &mut u32) -> CloseDecision {
    match code {
        4914 | 4915 => CloseDecision::Fatal(disconnect_detail(code)),
        4004 => CloseDecision::ClearTokenError(disconnect_detail(code)),
        4013 | 4014 => CloseDecision::Fatal(disconnect_detail(code)),
        4006 | 4007 | 4009 | 4900..=4913 => CloseDecision::Reconnect {
            clear_session: true,
            clear_token: true,
            delay: None,
            detail: CONNECTION_ERROR,
        },
        4008 => CloseDecision::Reconnect {
            clear_session: false,
            clear_token: false,
            delay: Some(RATE_LIMIT_DELAY),
            detail: CONNECTION_ERROR,
        },
        _ => {
            let delay = if connected_for < QUICK_DISCONNECT_THRESHOLD {
                *quick_disconnects = quick_disconnects.saturating_add(1);
                if *quick_disconnects >= MAX_QUICK_DISCONNECTS {
                    *quick_disconnects = 0;
                    Some(RATE_LIMIT_DELAY)
                } else {
                    None
                }
            } else {
                *quick_disconnects = 0;
                None
            };
            CloseDecision::Reconnect {
                clear_session: false,
                clear_token: false,
                delay,
                detail: CONNECTION_ERROR,
            }
        }
    }
}

fn disconnect_detail(code: u16) -> &'static str {
    match code {
        4004 => "QQ 登录凭据无效，请检查开放平台设置",
        4013 | 4014 => "QQ 机器人缺少消息权限，请检查开放平台设置",
        4914 | 4915 => "QQ 机器人当前无法连接，请检查开放平台状态",
        _ => CONNECTION_ERROR,
    }
}

fn queue_message(
    kind: &str,
    data: &Value,
    sequence: Option<u64>,
    bot_id: Option<&str>,
    inboxes: &Inboxes,
    api: &Api,
    can_pair: impl FnOnce(QqPairKind, &str) -> bool,
) -> GatewayResult<()> {
    let log = |stage: &str, detail: &str| {
        if kind.starts_with("GROUP_") {
            let tag = event_message_id(data)
                .map(message_tag)
                .unwrap_or_else(|| "-".into());
            let group =
                open_id(&data["group_openid"]).map(|id| api.conversation_id(QqScope::Group, id));
            let member = open_id(&data["author"]["member_openid"])
                .or_else(|| open_id(&data["author"]["id"]));
            let sender = group
                .as_deref()
                .zip(member)
                .map(|(group, member)| muse_sender_id(group, member));

            eprintln!(
                "QQ 入站 type={kind} seq={sequence:?} group={:.12} sender={:.12} msg={tag} stage={stage} detail={detail}",
                group.as_deref().unwrap_or("-"),
                sender.as_deref().unwrap_or("-")
            );
        }
    };
    let message = match Message::parse(kind, data, bot_id, inboxes, api) {
        Ok(message) => message,
        Err(reason) => {
            log("filtered", reason);
            return Ok(());
        }
    };
    if let Some((kind, code)) = message.pairing_request() {
        let already_owner = kind == QqPairKind::Friend
            && inboxes.bindings.borrow().owner.as_deref() == Some(message.target.as_str());
        if kind.scope() != message.scope || (!already_owner && !can_pair(kind, code)) {
            log("filtered", "invalid-pairing");
            return Ok(());
        }
    } else if !inboxes.bindings.borrow().allows(message.destination()) {
        log("filtered", "unbound");
        return Ok(());
    }
    if message.scope == QqScope::Group
        && !message.to_muse
        && let Some(activity) = &inboxes.ambient
    {
        activity.observe(&message);
        if message.ambient {
            log("observed", "local-group-conversation");
            return Ok(());
        }
    }
    let (inbox, mut route) = inboxes.for_message(&message);
    if route == "local-group" && !message.ambient {
        route = if message.quoted.is_some() {
            "local-group-quote"
        } else {
            "local-group-mention"
        };
    }
    // Advance the resume sequence only after a message is queued or deliberately filtered.
    match inbox.try_send(message) {
        Ok(()) => log("queued", route),
        Err(mpsc::error::TrySendError::Full(_)) => {
            log("queue-full", route);
            return Err("QQ 消息较多，正在重新接收");
        }
        Err(mpsc::error::TrySendError::Closed(_)) => {
            log("queue-closed", route);
            return Err("QQ 消息处理队列已关闭");
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::qq::api::validate_gateway_url;
    use tokio::net::TcpListener;
    use tokio_tungstenite::{
        accept_hdr_async,
        tungstenite::handshake::server::{Request, Response},
    };

    fn test_api() -> Api {
        Api {
            client: crate::http_client::DynamicClient::try_new(|b| b.build()).unwrap(),
            app_id: "102030405".into(),
            secret: "test-secret-12345".into(),
            token: AsyncMutex::new(Some((
                "cached-token".into(),
                Instant::now() + Duration::from_secs(600),
            ))),
            quotes: quotes::SentQuotes::default(),
            ambient: None,
        }
    }

    fn test_inboxes(owner: &str, direct_capacity: usize) -> (Inboxes, mpsc::Receiver<Message>) {
        let bindings = Arc::new(watch::Sender::new(Bindings {
            owner: Some(owner.into()),
            friends: Vec::new(),
            groups: Vec::new(),
        }));
        let (direct_tx, direct_rx) = mpsc::channel(direct_capacity);
        let (group_tx, _group_rx) = mpsc::channel(4);
        let (muse_tx, _muse_rx) = mpsc::channel(4);
        (
            Inboxes {
                private_muse: false,
                group_muse: false,
                group_muse_all: false,
                ambient: None,
                bindings,
                direct: direct_tx,
                groups: group_tx,
                muse: muse_tx,
            },
            direct_rx,
        )
    }

    #[test]
    fn gateway_url_allowlist_validation() {
        assert_eq!(
            validate_gateway_url("wss://api.bot.qq.com/websocket").unwrap(),
            "wss://api.bot.qq.com/websocket"
        );
        assert_eq!(
            validate_gateway_url("wss://api.sgroup.qq.com/websocket").unwrap(),
            "wss://api.sgroup.qq.com/websocket"
        );
        assert!(validate_gateway_url("ws://api.bot.qq.com/websocket").is_err());
        assert!(validate_gateway_url("https://api.bot.qq.com/websocket").is_err());
        assert!(validate_gateway_url("wss://evil.example.com/websocket").is_err());
        assert!(validate_gateway_url("wss://api.bot.qq.com.evil.com/websocket").is_err());
        assert!(validate_gateway_url("wss://api.bot.qq.com:8443/websocket").is_err());
        assert!(validate_gateway_url("wss://user@api.bot.qq.com/websocket").is_err());
        assert!(validate_gateway_url("wss://user:pass@api.bot.qq.com/websocket").is_err());
        assert!(validate_gateway_url("not-a-url").is_err());
    }

    #[test]
    fn heartbeat_clamping_and_silence_watchdog() {
        assert_eq!(clamp_heartbeat_interval_ms(&json!({})), 41_250);
        assert_eq!(
            clamp_heartbeat_interval_ms(&json!({"heartbeat_interval": 0})),
            41_250
        );
        assert_eq!(
            clamp_heartbeat_interval_ms(&json!({"heartbeat_interval": 2_000})),
            10_000
        );
        assert_eq!(
            clamp_heartbeat_interval_ms(&json!({"heartbeat_interval": 45_000})),
            45_000
        );
        assert_eq!(
            clamp_heartbeat_interval_ms(&json!({"heartbeat_interval": 300_000})),
            120_000
        );
        assert_eq!(
            silence_watchdog_duration(10_000),
            Duration::from_millis(95_000)
        );
        assert_eq!(
            silence_watchdog_duration(45_000),
            Duration::from_millis(105_000)
        );
        assert_eq!(
            silence_watchdog_duration(120_000),
            Duration::from_millis(255_000)
        );
    }

    #[test]
    fn auth_payload_identify_vs_resume() {
        let identify = auth_payload(None, "tok-abc");
        assert_eq!(identify["op"], OP_IDENTIFY);
        assert_eq!(identify["d"]["token"], "QQBot tok-abc");
        assert_eq!(identify["d"]["intents"], 33_554_432);
        assert_eq!(identify["d"]["shard"], json!([0, 1]));

        let session_without_seq = Session {
            session_id: "sess-1".into(),
            last_seq: None,
        };
        let identify_no_seq = auth_payload(Some(&session_without_seq), "tok-abc");
        assert_eq!(identify_no_seq["op"], OP_IDENTIFY);

        let session_with_seq = Session {
            session_id: "sess-1".into(),
            last_seq: Some(42),
        };
        let resume = auth_payload(Some(&session_with_seq), "tok-abc");
        assert_eq!(resume["op"], OP_RESUME);
        assert_eq!(resume["d"]["token"], "QQBot tok-abc");
        assert_eq!(resume["d"]["session_id"], "sess-1");
        assert_eq!(resume["d"]["seq"], 42);
    }

    #[test]
    fn close_code_state_transitions() {
        let mut quick = 0;
        assert_eq!(
            classify_close(4914, Duration::from_secs(10), &mut quick),
            CloseDecision::Fatal(disconnect_detail(4914))
        );
        assert_eq!(
            classify_close(4915, Duration::from_secs(10), &mut quick),
            CloseDecision::Fatal(disconnect_detail(4915))
        );
        assert_eq!(
            classify_close(4004, Duration::from_secs(10), &mut quick),
            CloseDecision::ClearTokenError(disconnect_detail(4004))
        );
        assert_eq!(
            classify_close(4013, Duration::from_secs(10), &mut quick),
            CloseDecision::Fatal(disconnect_detail(4013))
        );
        assert_eq!(
            classify_close(4014, Duration::from_secs(10), &mut quick),
            CloseDecision::Fatal(disconnect_detail(4014))
        );
        for code in [4006, 4007, 4009, 4900, 4913] {
            assert_eq!(
                classify_close(code, Duration::from_secs(10), &mut quick),
                CloseDecision::Reconnect {
                    clear_session: true,
                    clear_token: true,
                    delay: None,
                    detail: CONNECTION_ERROR,
                }
            );
        }
        assert_eq!(
            classify_close(4008, Duration::from_secs(10), &mut quick),
            CloseDecision::Reconnect {
                clear_session: false,
                clear_token: false,
                delay: Some(RATE_LIMIT_DELAY),
                detail: CONNECTION_ERROR,
            }
        );

        // 3 consecutive quick disconnects (< 5s) enforce 60s delay and reset counter.
        for expected_delay in [None, None, Some(RATE_LIMIT_DELAY)] {
            assert_eq!(
                classify_close(1006, Duration::from_secs(2), &mut quick),
                CloseDecision::Reconnect {
                    clear_session: false,
                    clear_token: false,
                    delay: expected_delay,
                    detail: CONNECTION_ERROR,
                }
            );
        }
        assert_eq!(quick, 0);

        // A long-lived connection resets the quick-disconnect counter.
        let _ = classify_close(1006, Duration::from_secs(1), &mut quick);
        assert_eq!(quick, 1);
        let _ = classify_close(1000, Duration::from_secs(10), &mut quick);
        assert_eq!(quick, 0);
    }

    #[tokio::test]
    async fn live_loopback_ws_protocol_identify_dispatch_reconnect_resume_and_cancel() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let ws_url = format!("ws://{addr}/websocket");
        let cancel = CancellationToken::new();
        let server_cancel = cancel.clone();

        let server = tokio::spawn(async move {
            // Connection 1: HELLO -> IDENTIFY -> READY -> C2C_MESSAGE_CREATE -> HEARTBEAT_ACK -> RECONNECT
            let (stream, _) = listener.accept().await.unwrap();
            let mut ws = accept_hdr_async(stream, |req: &Request, resp: Response| {
                assert_eq!(
                    req.headers()
                        .get(USER_AGENT)
                        .and_then(|value| value.to_str().ok()),
                    Some(GATEWAY_USER_AGENT)
                );
                Ok(resp)
            })
            .await
            .unwrap();

            ws.send(WsMessage::Text(
                json!({"op": 10, "d": {"heartbeat_interval": 30_000}})
                    .to_string()
                    .into(),
            ))
            .await
            .unwrap();

            let identify_msg = ws.next().await.unwrap().unwrap();
            let identify: Value = serde_json::from_str(identify_msg.to_text().unwrap()).unwrap();
            assert_eq!(identify["op"], OP_IDENTIFY);
            assert_eq!(identify["d"]["token"], "QQBot live-token");
            assert_eq!(identify["d"]["intents"], 33_554_432);
            assert_eq!(identify["d"]["shard"], json!([0, 1]));

            ws.send(WsMessage::Text(
                json!({
                    "op": 0,
                    "s": 1,
                    "t": "READY",
                    "d": {
                        "session_id": "sess-live-1",
                        "user": { "id": "bot-open-123" }
                    }
                })
                .to_string()
                .into(),
            ))
            .await
            .unwrap();

            ws.send(WsMessage::Text(
                json!({
                    "op": 0,
                    "s": 2,
                    "t": "C2C_MESSAGE_CREATE",
                    "d": {
                        "id": "msg-100",
                        "content": "hello rust gateway",
                        "timestamp": crate::host::now_ms(),
                        "author": { "user_openid": "owner-openid-1" }
                    }
                })
                .to_string()
                .into(),
            ))
            .await
            .unwrap();

            ws.send(WsMessage::Text(json!({"op": 11}).to_string().into()))
                .await
                .unwrap();

            ws.send(WsMessage::Text(json!({"op": 7}).to_string().into()))
                .await
                .unwrap();
            let _ = ws.next().await;

            // Connection 2: HELLO -> RESUME -> RESUMED -> graceful cancel sends Close frame
            let (stream, _) = listener.accept().await.unwrap();
            let mut ws = tokio_tungstenite::accept_async(stream).await.unwrap();
            ws.send(WsMessage::Text(
                json!({"op": 10, "d": {"heartbeat_interval": 30_000}})
                    .to_string()
                    .into(),
            ))
            .await
            .unwrap();

            let resume_msg = ws.next().await.unwrap().unwrap();
            let resume: Value = serde_json::from_str(resume_msg.to_text().unwrap()).unwrap();
            assert_eq!(resume["op"], OP_RESUME);
            assert_eq!(resume["d"]["token"], "QQBot live-token");
            assert_eq!(resume["d"]["session_id"], "sess-live-1");
            assert_eq!(resume["d"]["seq"], 2);

            ws.send(WsMessage::Text(
                json!({"op": 0, "s": 3, "t": "RESUMED", "d": {}})
                    .to_string()
                    .into(),
            ))
            .await
            .unwrap();

            tokio::time::sleep(Duration::from_millis(30)).await;
            server_cancel.cancel();

            let close_frame = ws.next().await.unwrap().unwrap();
            assert!(matches!(close_frame, WsMessage::Close(_)));
        });

        let api = test_api();
        let (inboxes, mut direct_rx) = test_inboxes("owner-openid-1", 4);
        let mut resume = Resume::default();
        let mut phases: Vec<&'static str> = Vec::new();

        // Session 1
        let ws1 = open_socket(&ws_url, &cancel).await.unwrap().unwrap();
        let outcome1 = run_session(
            ws1,
            "bot-1",
            &api,
            &inboxes,
            &mut resume,
            "live-token",
            INITIAL_STARTUP_DEADLINE,
            &cancel,
            |phase, _| phases.push(phase),
            |_, _| false,
        )
        .await;
        assert_eq!(
            outcome1,
            SessionOutcome::Reconnect {
                delay: None,
                detail: CONNECTION_ERROR,
                became_online: true,
            }
        );
        assert_eq!(
            resume.session,
            Some(Session {
                session_id: "sess-live-1".into(),
                last_seq: Some(2),
            })
        );
        assert_eq!(resume.bot_id.as_deref(), Some("bot-open-123"));
        let queued = direct_rx.try_recv().unwrap();
        assert_eq!(queued.id, "msg-100");
        assert_eq!(queued.text, "hello rust gateway");

        // Session 2 (resume + graceful cancel)
        let ws2 = open_socket(&ws_url, &cancel).await.unwrap().unwrap();
        let outcome2 = run_session(
            ws2,
            "bot-1",
            &api,
            &inboxes,
            &mut resume,
            "live-token",
            RECONNECT_STARTUP_DEADLINE,
            &cancel,
            |phase, _| phases.push(phase),
            |_, _| false,
        )
        .await;
        assert_eq!(outcome2, SessionOutcome::Cancelled);
        assert_eq!(resume.session.as_ref().and_then(|s| s.last_seq), Some(3));
        assert_eq!(phases, vec!["online", "connecting", "online"]);

        server.await.unwrap();
    }

    #[tokio::test]
    async fn live_loopback_ws_invalid_session_and_queue_full_replay_guarantee() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let ws_url = format!("ws://{addr}/websocket");
        let cancel = CancellationToken::new();

        let server = tokio::spawn(async move {
            // Connection 1: op=9 (d=false) clears session & token and delays 3s
            let (stream, _) = listener.accept().await.unwrap();
            let mut ws = tokio_tungstenite::accept_async(stream).await.unwrap();
            ws.send(WsMessage::Text(
                json!({"op": 9, "d": false}).to_string().into(),
            ))
            .await
            .unwrap();
            let _ = ws.next().await;

            // Connection 2: READY (s=10) then two C2C messages into capacity-1 channel
            let (stream, _) = listener.accept().await.unwrap();
            let mut ws = tokio_tungstenite::accept_async(stream).await.unwrap();
            ws.send(WsMessage::Text(
                json!({
                    "op": 0,
                    "s": 10,
                    "t": "READY",
                    "d": { "session_id": "sess-replay", "user": { "id": "bot-2" } }
                })
                .to_string()
                .into(),
            ))
            .await
            .unwrap();
            let now = crate::host::now_ms();
            for (seq, id) in [(11, "msg-1"), (12, "msg-2")] {
                ws.send(WsMessage::Text(
                    json!({
                        "op": 0,
                        "s": seq,
                        "t": "C2C_MESSAGE_CREATE",
                        "d": {
                            "id": id,
                            "content": "ping",
                            "timestamp": now,
                            "author": { "user_openid": "owner-openid-2" }
                        }
                    })
                    .to_string()
                    .into(),
                ))
                .await
                .unwrap();
            }
            let _ = ws.next().await;
        });

        let api = test_api();
        let (inboxes, _direct_rx) = test_inboxes("owner-openid-2", 1);
        let mut resume = Resume {
            session: Some(Session {
                session_id: "stale-sess".into(),
                last_seq: Some(9),
            }),
            ..Resume::default()
        };

        // Connection 1: op=9 non-resumable
        let ws1 = open_socket(&ws_url, &cancel).await.unwrap().unwrap();
        let outcome1 = run_session(
            ws1,
            "bot-2",
            &api,
            &inboxes,
            &mut resume,
            "tok",
            INITIAL_STARTUP_DEADLINE,
            &cancel,
            |_, _| {},
            |_, _| false,
        )
        .await;
        assert_eq!(
            outcome1,
            SessionOutcome::Reconnect {
                delay: Some(INVALID_SESSION_DELAY),
                detail: CONNECTION_ERROR,
                became_online: false,
            }
        );
        assert!(resume.session.is_none());
        assert!(api.token.lock().await.is_none());

        // Connection 2: queue full must NOT advance last_seq past msg-1 (seq=11)
        let ws2 = open_socket(&ws_url, &cancel).await.unwrap().unwrap();
        let outcome2 = run_session(
            ws2,
            "bot-2",
            &api,
            &inboxes,
            &mut resume,
            "tok",
            INITIAL_STARTUP_DEADLINE,
            &cancel,
            |_, _| {},
            |_, _| false,
        )
        .await;
        assert_eq!(
            outcome2,
            SessionOutcome::Fatal {
                detail: "QQ 消息较多，正在重新接收",
                became_online: true,
            }
        );
        assert_eq!(
            resume.session,
            Some(Session {
                session_id: "sess-replay".into(),
                last_seq: Some(11),
            })
        );

        server.await.unwrap();
    }
}
