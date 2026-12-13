use super::*;
use crate::{config::Config, error::ApiError};
use tokio_util::sync::CancellationToken;

// Video rewriting shares the host configuration, transport and Ollama queue.
// It does not borrow persona/tool settings from a conversational chat request.
impl ChatService {
    pub(crate) async fn mechanical_status(
        &self,
        config: &Config,
        cancel: &CancellationToken,
    ) -> crate::error::Result<Value> {
        let work = async {
            let settings = self
                .settings
                .get_or_init(|| settings::Settings::read(config))
                .await;
            if let Some(api) = settings.read_host().await {
                return json!({"available":true,"source":"api","model":api.model,"label":format!("API · {}",api.model)});
            }
            let status = self.client.ollama.status(&self.client.transport, settings).await;
            if status["online"] == true
                && status["models"].as_array().is_some_and(|m| !m.is_empty())
            {
                let model = status["model"].as_str().unwrap_or("");
                json!({"available":true,"source":"ollama","model":model,"label":format!("Ollama · {model}")})
            } else {
                json!({"available":false,"source":null,"model":"","label":"","reason":"没有可用的 AI 模型：请在控制面板的聊天设置中配置 API，或启动本地 Ollama。"})
            }
        };
        tokio::select! { value=work=>Ok(value),_=cancel.cancelled()=>Err(cancelled()) }
    }

    pub(crate) async fn mechanical_complete(
        &self,
        config: &Config,
        messages: Vec<Value>,
        cancel: CancellationToken,
    ) -> crate::error::Result<String> {
        let work = async {
            let settings = self
                .settings
                .get_or_init(|| settings::Settings::read(config))
                .await;
            if let Some(api) = settings.read_host().await {
                return complete_api(&self.client.transport, &api, messages, &cancel).await;
            }
            let input = validation::Input::plain(String::new(), messages);
            let prepared = self.client
                .ollama
                .prepare(&self.client.transport, settings, input, None, &cancel)
                .await?;
            stream::collect_text(prepared, cancel.clone()).await
        };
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
            input.sampling.max_tokens = Some(max_tokens);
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
        let work = async {
            let messages = vec![
                json!({
                    "role": "system",
                    "content": ZH_JA_TRANSLATE_PROMPT,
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
                    1200,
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

fn clean_translation(raw: &str) -> String {
    let trimmed = raw.trim();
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

// Keep non-conversational calls on the same provider parameter contract.
pub(super) async fn complete_api(
    client: &transport::Transport,
    api: &validation::Api,
    messages: Vec<Value>,
    cancel: &CancellationToken,
) -> Result<String> {
    let target = url::Url::parse(&api.base_url)
        .and_then(|base| base.join(&api.pathname))
        .map_err(|_| Error::invalid("站主 API 地址无效"))?;
    let input = validation::Input::plain(api.model.clone(), messages);
    let session_id = input.session_id.clone();
    let mut body = compatible::payload(input, api);
    body["stream"] = json!(false);
    let body = request_body::encode(body, None, cancel).await?;
    let response = client
        .send(
            target,
            transport::Request {
                body: Some(body),
                key: &api.key,
                session_id: Some(&session_id),
                public_only: false,
                idle: Duration::from_secs(120),
                total: Duration::from_secs(120),
                accept: "application/json",
            },
        )
        .await?;
    let response = transport::success(response, 64 * 1024, "AI 上游返回").await?;
    let mut value: Value =
        serde_json::from_slice(transport::bounded(response, 1024 * 1024).await?.as_ref())
            .map_err(|_| Error::stream("INVALID_UPSTREAM_JSON", "AI 上游返回了无法解析的响应"))?;
    if let Some(error) = compatible::response_error(&value, &api.vendor) {
        return Err(error);
    }
    let content = value
        .get_mut("choices")
        .and_then(Value::as_array_mut)
        .and_then(|choices| choices.first_mut())
        .and_then(|choice| choice.get_mut("message"))
        .and_then(|message| message.get_mut("content"))
        .map(Value::take);
    match content {
        Some(Value::String(content)) if !content.trim().is_empty() => Ok(content),
        _ => Err(Error::stream("EMPTY_RESPONSE", "AI 上游返回空内容")),
    }
}
