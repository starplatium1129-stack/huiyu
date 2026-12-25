use super::*;
use crate::error::ApiError;
use tokio_util::sync::CancellationToken;

// Video rewriting shares the host configuration, transport and Ollama queue,
// and can also use the user's active chat provider when passed by the studio.
impl ChatService {
    pub(crate) async fn mechanical_status(
        &self,
        app: &AppState,
        cancel: &CancellationToken,
    ) -> crate::error::Result<Value> {
        let work = async {
            let settings = self.settings(app).await;
            if let Some(api) = settings.read_host().await {
                return json!({"available":true,"source":"api","model":api.model,"label":format!("API · {}",api.model)});
            }
            if let Ok(conn) = self.strata.connection(None, cancel).await {
                let model = match &conn.api {
                    validation::ApiSource::Personal(api) => api.model.as_str(),
                    validation::ApiSource::Host => "",
                };
                return json!({"available":true,"source":"strata","model":model,"label":format!("本地千问 · {model}")});
            }
            if let Some((_, model, label)) = self.client.chatgpt.vision_selection(settings).await {
                return json!({"available":true,"source":"chatgpt","model":model,"label":format!("ChatGPT · {label}")});
            }
            let status = self.client.ollama.status(&self.client.transport, settings).await;
            if status["online"] == true
                && status["models"].as_array().is_some_and(|m| !m.is_empty())
            {
                let model = status["model"].as_str().unwrap_or("");
                json!({"available":true,"source":"ollama","model":model,"label":format!("Ollama · {model}")})
            } else {
                json!({"available":false,"source":null,"model":"","label":"","reason":"没有可用的 AI 模型：请在聊天设置或控制面板配置 API、ChatGPT、本地千问或启动 Ollama。"})
            }
        };
        tokio::select! { value=work=>Ok(value),_=cancel.cancelled()=>Err(cancelled()) }
    }

    pub(crate) async fn mechanical_complete(
        self: &Arc<Self>,
        app: &AppState,
        messages: Vec<Value>,
        chat_config: Option<&Value>,
        cancel: CancellationToken,
    ) -> crate::error::Result<String> {
        let work = self.complete_with_configured_chat(
            app,
            messages,
            chat_config,
            0.3,
            4000,
            true,
            cancel.clone(),
        );
        tokio::select! {
            value=work=>value.map_err(|error|ApiError::new(error.status.as_u16(),error.code,error.message)),
            _=cancel.cancelled()=>Err(cancelled()),
        }
    }

    pub(super) async fn complete_with_configured_chat(
        self: &Arc<Self>,
        app: &AppState,
        messages: Vec<Value>,
        payload: Option<&Value>,
        temperature: f64,
        max_tokens: u32,
        allow_local_only: bool,
        cancel: CancellationToken,
    ) -> Result<String> {
        let first = self
            .complete_with_configured_chat_once(
                app,
                messages.clone(),
                payload,
                temperature,
                Some(max_tokens),
                allow_local_only,
                cancel.clone(),
            )
            .await;
        match first {
            Err(ref error) if error.code == "EMPTY_RESPONSE" && !cancel.is_cancelled() => {
                self.complete_with_configured_chat_once(
                    app,
                    messages,
                    payload,
                    temperature,
                    None,
                    allow_local_only,
                    cancel,
                )
                .await
            }
            other => other,
        }
    }

    async fn complete_with_configured_chat_once(
        self: &Arc<Self>,
        app: &AppState,
        messages: Vec<Value>,
        payload: Option<&Value>,
        temperature: f64,
        max_tokens: Option<u32>,
        allow_local_only: bool,
        cancel: CancellationToken,
    ) -> Result<String> {
        let settings = self.settings(app).await;
        let managed_auth = app.control.as_ref().map(|control| control.llama_auth());
        let provider = payload
            .and_then(|value| value.get("provider"))
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("");
        let requested_model = payload
            .and_then(|value| value.get("model"))
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("")
            .to_owned();
        let make_input = |model: String, api: Option<validation::ApiSource>| {
            let mut input = validation::Input::plain(model, messages.clone());
            input.api = api;
            input.sampling.temperature = Some(temperature);
            input.sampling.max_tokens = max_tokens;
            input.disable_bubble_split = true;
            input
        };

        let prepared = match provider {
            "strata" if allow_local_only => {
                let strata_profile = payload
                    .and_then(|value| value.get("strataProfile"))
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty());
                let conn = self.strata.connection(strata_profile, &cancel).await?;
                compatible::prepare(
                    &self.client.transport,
                    settings,
                    make_input(requested_model, Some(conn.api)),
                    false,
                    managed_auth.as_ref(),
                    None,
                    &cancel,
                )
                .await?
            }
            "chatgpt" if allow_local_only => {
                let client_id = payload
                    .and_then(|value| value.get("chatgptClientId"))
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty());
                responses::prepare(
                    &self.client,
                    settings,
                    make_input(requested_model, None),
                    client_id,
                    None,
                    &cancel,
                )
                .await?
            }
            "api" => {
                let host_mode = payload.is_some_and(|value| value["hostConfig"] == true);
                let personal = if !host_mode {
                    payload
                        .and_then(|value| value.get("api"))
                        .filter(|api| {
                            api["baseUrl"].as_str().is_some_and(|s| !s.trim().is_empty())
                                && api["model"].as_str().is_some_and(|s| !s.trim().is_empty())
                        })
                } else {
                    None
                };
                if host_mode {
                    compatible::prepare(
                        &self.client.transport,
                        settings,
                        make_input(requested_model, Some(validation::ApiSource::Host)),
                        !allow_local_only,
                        managed_auth.as_ref(),
                        None,
                        &cancel,
                    )
                    .await?
                } else if let Some(api_value) = personal {
                    let api = validation::api(api_value)?;
                    compatible::prepare(
                        &self.client.transport,
                        settings,
                        make_input(requested_model, Some(validation::ApiSource::Personal(api))),
                        !allow_local_only,
                        managed_auth.as_ref(),
                        None,
                        &cancel,
                    )
                    .await?
                } else {
                    self.prepare_auto_translate(
                        settings,
                        managed_auth.as_ref(),
                        &make_input,
                        allow_local_only,
                        &cancel,
                    )
                    .await?
                }
            }
            "local" => {
                self.client.ollama
                    .prepare(
                        &self.client.transport,
                        settings,
                        make_input(requested_model, None),
                        None,
                        &cancel,
                    )
                    .await?
            }
            _ => {
                self.prepare_auto_translate(
                    settings,
                    managed_auth.as_ref(),
                    &make_input,
                    allow_local_only,
                    &cancel,
                )
                .await?
            }
        };
        stream::collect_text(prepared, cancel).await
    }

    pub(crate) async fn translate_zh_ja(
        self: &Arc<Self>,
        app: &AppState,
        text: &str,
        payload: Option<&Value>,
        allow_local_only: bool,
        cancel: CancellationToken,
    ) -> crate::error::Result<String> {
        let irodori_expressive = app
            .voice
            .as_ref()
            .is_some_and(|voice| voice.engine_id() == "irodori-tts");
        let work = async {
            let messages = vec![
                json!({
                    "role": "system",
                    "content": if irodori_expressive {
                        ZH_JA_TRANSLATE_IRODORI_PROMPT
                    } else {
                        ZH_JA_TRANSLATE_PROMPT
                    },
                }),
                json!({
                    "role": "user",
                    "content": text,
                }),
            ];
            let raw = self
                .complete_with_configured_chat(
                    app,
                    messages,
                    payload,
                    0.3,
                    2400,
                    allow_local_only,
                    cancel.clone(),
                )
                .await?;
            let cleaned = clean_translation(&raw);
            if cleaned.is_empty() {
                return Err(Error::stream("EMPTY_RESPONSE", "AI 没有返回可用的日语译文"));
            }
            Ok(cleaned)
        };
        tokio::select! {
            biased;
            _ = cancel.cancelled() => Err(cancelled()),
            value = work => value.map_err(|error| ApiError::new(error.status.as_u16(), error.code, error.message)),
        }
    }

    async fn prepare_auto_translate<F>(
        self: &Arc<Self>,
        settings: &settings::Settings,
        managed_auth: Option<&(String, String)>,
        make_input: &F,
        allow_local_only: bool,
        cancel: &CancellationToken,
    ) -> Result<stream::Prepared>
    where
        F: Fn(String, Option<validation::ApiSource>) -> validation::Input,
    {
        if settings.read_host().await.is_some() {
            return compatible::prepare(
                &self.client.transport,
                settings,
                make_input(String::new(), Some(validation::ApiSource::Host)),
                !allow_local_only,
                managed_auth,
                None,
                cancel,
            )
            .await;
        }
        if allow_local_only && let Ok(conn) = self.strata.connection(None, cancel).await {
            return compatible::prepare(
                &self.client.transport,
                settings,
                make_input(String::new(), Some(conn.api)),
                false,
                managed_auth,
                None,
                cancel,
            )
            .await;
        }
        if allow_local_only && let Some((client_id, model, _)) = self.client.chatgpt.vision_selection(settings).await {
            return responses::prepare(
                &self.client,
                settings,
                make_input(model, None),
                Some(&client_id),
                None,
                cancel,
            )
            .await;
        }
        let status = self.client.ollama.status(&self.client.transport, settings).await;
        if status["online"] == true
            && status["models"].as_array().is_some_and(|models| !models.is_empty())
        {
            return self.client
                .ollama
                .prepare(&self.client.transport, settings, make_input(String::new(), None), None, cancel)
                .await;
        }
        Err(Error::new(
            409,
            "TRANSLATION_UNCONFIGURED",
            "没有可用的聊天 AI 模型进行翻译：请先在聊天或控制面板配置 API、ChatGPT、本地千问或 Ollama。",
        ))
    }
}

const ZH_JA_TRANSLATE_PROMPT: &str = concat!(
    "你是二次元角色日语配音译者。请把用户提供的中文台词或旁白翻译成自然、口语化的日语配音稿。\n",
    "要求：\n",
    "1. 只输出最终日语译文，不要加任何解释、注释、罗马音、括号说明、引号或前后缀。\n",
    "2. 保留原句的语气、人称、情绪和停顿，适合直接朗读。\n",
    "3. 如果原文有多行，保持对应分行。"
);

const ZH_JA_TRANSLATE_IRODORI_PROMPT: &str = concat!(
    "你是二次元角色 Irodori 日语配音译者。请把用户提供的中文台词翻译成自然、口语化的日语配音稿，并按原句真实情绪自主配好 Irodori 语气演出标记。\n",
    "要求：\n",
    "1. 只输出最终日语配音稿，不要加解释、注释、罗马音、长篇动作括号或引号。\n",
    "2. 平淡陈述句保持自然口语不硬加标记；情绪明显时按需点缀短情绪括号（仅限（小声）（哭）（怒）（吃醋）（害羞）（笑））及语气符号（♡、～、……、♪、！？、☆、///、句尾 ww），害羞慌乱可适当结巴，贴近感可自然保留呼吸词或拟声词。\n",
    "3. 保留原句的人称、停顿与情绪转折；如果原文有多行，保持对应分行。"
);

pub(crate) fn strip_reasoning_tags(raw: &str) -> String {
    let mut stripped = raw.trim().to_owned();
    for tag in ["think", "thought", "reasoning"] {
        let open_prefix = format!("<{tag}");
        let close = format!("</{tag}>");
        let mut search_from = 0usize;
        loop {
            let lower = stripped.to_ascii_lowercase();
            let Some(rel_start) = lower[search_from..].find(&open_prefix) else {
                break;
            };
            let start = search_from + rel_start;
            let after_tag = start + open_prefix.len();
            let next_byte = lower.as_bytes().get(after_tag).copied();
            if !matches!(next_byte, Some(b'>' | b' ' | b'\t' | b'\r' | b'\n' | b'/')) {
                search_from = after_tag;
                continue;
            }
            if let Some(rel_end) = lower[after_tag..].find(&close) {
                stripped.replace_range(start..after_tag + rel_end + close.len(), "");
                search_from = start;
            } else {
                stripped.truncate(start);
                break;
            }
        }
    }
    stripped.trim().to_owned()
}

fn clean_translation(raw: &str) -> String {
    let stripped = strip_reasoning_tags(raw);
    let trimmed = stripped.as_str();
    let unfenced = if let Some(rest) = trimmed.strip_prefix("```") {
        let body = rest.split_once('\n').map_or(rest, |(_, body)| body);
        body.trim().strip_suffix("```").unwrap_or(body).trim()
    } else {
        trimmed
    };
    unfenced
        .strip_prefix('"')
        .and_then(|s| s.strip_suffix('"'))
        .unwrap_or(unfenced)
        .trim()
        .to_owned()
}
fn cancelled() -> ApiError {
    ApiError::new(499, "ABORT_ERR", "AI 请求已取消")
}
