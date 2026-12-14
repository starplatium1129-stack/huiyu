use super::{
    Duration, Error, Result, persona, request_body,
    settings::Settings,
    stream::{Event, Prepared, Protocol, ToolCall},
    transport::{self, Request, Transport},
    validation::{Api, ApiSource, Input},
};
use serde_json::{Value, json};
use tokio_util::sync::CancellationToken;

pub async fn prepare(
    client: &Transport,
    settings: &Settings,
    mut input: Input,
    remote: bool,
    managed_auth: Option<&(String, String)>,
    admission: Option<&request_body::Admission>,
    cancel: &CancellationToken,
) -> Result<Prepared> {
    let source = input.api.take().unwrap();
    let public_only = remote && matches!(&source, ApiSource::Personal(_));
    let mut api = match source {
        ApiSource::Host => settings.read_host().await.ok_or_else(|| {
            Error::new(
                400,
                "HOST_CONFIG_MISSING",
                "站主尚未配置 API，请在控制面板的聊天设置中保存",
            )
        })?,
        ApiSource::Personal(api) => api,
    };
    // Host settings may change in another window while screenshot consent is
    // open. Compare the actual frozen recipient before sending any tool data.
    if let Some(origin) = &input.tool_result_origin
        && target(&api, &api.pathname)?.origin().ascii_serialization() != *origin
    {
        return Err(Error::new(
            409,
            "TOOL_DESTINATION_CHANGED",
            "API 接收地址已改变，工具结果未发送；请重新发起并授权",
        ));
    }
    if let Some((origin, key)) = managed_auth
        && api.model == "huiyu-local"
        && api.base_url == *origin
        && api.pathname == "/v1/chat/completions"
    {
        api.key = key.clone();
    }
    if api.vendor == "openai"
        && (input.tools || input.web_search)
        && ["gpt-6-astra", "gpt-6.1-sol"]
            .iter()
            .any(|model| api.model == *model || api.model.starts_with(&format!("{model}-")))
    {
        return Err(Error::new(
            400,
            "UNSUPPORTED_TOOL_MODEL",
            "此模型的工具调用需要 Responses 协议；请关闭房间工具和联网检索，或改用 GPT-6 Luna",
        ));
    }
    if api.vendor == "kimi"
        && (api.model.starts_with("kimi-k3") || api.model.starts_with("kimi-k2.7-code"))
    {
        return Err(Error::new(
            400,
            "UNSUPPORTED_CHAT_MODEL",
            "此 Kimi 模型需要跨轮完整思考上下文，当前房间尚未接入；请改用 Kimi K2.6",
        ));
    }
    if api.vendor == "deepseek"
        && (input.tools || input.web_search)
        && !input.reasoning.is_empty()
        && input.reasoning != "off"
    {
        return Err(Error::new(
            400,
            "UNSUPPORTED_TOOL_REASONING",
            "DeepSeek 思考工具模式需要跨轮完整思考上下文；请关闭思考，或关闭房间工具和联网检索",
        ));
    }
    let destination = target(&api, &api.pathname)?;
    let japanese_voice = input.japanese_voice;
    if japanese_voice {
        super::stream::japanese_voice::prompt(&mut input.messages);
    }
    let session_id = std::mem::take(&mut input.session_id);
    let payload_value = payload(input, &api);
    let openrouter_fallback = (api.vendor == "openrouter")
        .then(|| openrouter_fallback_payload(&payload_value))
        .flatten();
    let body = request_body::encode(payload_value, admission, cancel).await?;
    let response = client
        .send(
            destination.clone(),
            Request {
                body: Some(body),
                key: &api.key,
                session_id: Some(&session_id),
                public_only,
                idle: Duration::from_secs(120),
                total: Duration::from_secs(600),
                accept: "text/event-stream, application/json",
            },
        )
        .await?;
    let response = match transport::success(response, 64 * 1024, "自定义 API 返回").await {
        Ok(response) => response,
        Err(error)
            if error.status.as_u16() == 400
                && error.code == "UPSTREAM_PARAMETERS"
                && openrouter_fallback.is_some() =>
        {
            let fallback_body =
                request_body::encode(openrouter_fallback.unwrap(), admission, cancel).await?;
            let retry = client
                .send(
                    destination,
                    Request {
                        body: Some(fallback_body),
                        key: &api.key,
                        session_id: Some(&session_id),
                        public_only,
                        idle: Duration::from_secs(120),
                        total: Duration::from_secs(600),
                        accept: "text/event-stream, application/json",
                    },
                )
                .await?;
            transport::success(retry, 64 * 1024, "自定义 API 返回").await?
        }
        Err(mut error) => {
            if error.status.as_u16() == 403 && api.vendor == "opencode"
                && api.pathname.contains("/go/") && api.model == "deepseek-v4.1-flash-free"
            {
                error.message.push_str(" DeepSeek V4.1 Flash Free 当前列在普通 API 通道；请将服务改为 OpenCode Zen，保留 deepseek-v4.1-flash-free 模型，并填写该通道的密钥。");
            }
            return Err(error);
        }
    };
    let sse = response
        .headers()
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.to_lowercase().contains("text/event-stream"));
    Ok(Prepared {
        response,
        model: api.model,
        wait_ms: 0,
        protocol: if sse { Protocol::Sse } else { Protocol::Json },
        permit: None,
        japanese_voice,
    })
}
// Some OpenRouter endpoints reject explicit reasoning toggles or custom sampling overrides
// on mandatory-reasoning models. Strip those optional fields for a single clean retry.
fn openrouter_fallback_payload(payload_value: &Value) -> Option<Value> {
    let mut fallback = payload_value.clone();
    let obj = fallback.as_object_mut()?;
    let mut changed = false;
    for key in [
        "reasoning",
        "temperature",
        "top_p",
        "frequency_penalty",
        "presence_penalty",
    ] {
        changed |= obj.remove(key).is_some();
    }
    changed.then_some(fallback)
}

// A cloud model may share a name, but cannot receive local sampler extensions.
fn supports_dry(api: &Api) -> bool {
    api.model == "huiyu-local"
        && api.pathname == "/v1/chat/completions"
        && url::Url::parse(&api.base_url).is_ok_and(|url| match url.host() {
            Some(url::Host::Ipv4(ip)) => ip.is_loopback(),
            Some(url::Host::Ipv6(ip)) => ip.is_loopback(),
            Some(url::Host::Domain("localhost")) => true,
            _ => false,
        })
}

pub fn payload(input: Input, api: &Api) -> Value {
    let mut value = json!({"model":api.model,"stream":true});
    if supports_dry(api)
        && let Some(dry_multiplier) = input.sampling.dry_multiplier
    {
        value["dry_multiplier"] = json!(dry_multiplier);
    }
    value["messages"] = Value::Array(if api.vendor == "openai" {
        input.messages
    } else {
        persona::single_system_messages(input.messages)
    });
    let thinking = !input.reasoning.is_empty() && input.reasoning != "off";
    if api.vendor == "deepseek" {
        value["thinking"] = json!({"type":if thinking{"enabled"}else{"disabled"}});
        if thinking {
            value["reasoning_effort"] = json!(match input.reasoning.as_str() {
                "low" => "low",
                "medium" => "high",
                _ => "max",
            });
        }
    } else if api.vendor == "openai"
        && (api.model.starts_with("gpt-6-luna") || api.model.starts_with("gpt-6-sol"))
    {
        // Chat Completions only supports Luna tool calls without reasoning.
        value["reasoning_effort"] = json!(if input.tools || input.web_search || !thinking {
            "none"
        } else {
            &input.reasoning
        });
    } else if api.vendor == "gemini" && api.model.starts_with("gemini-") {
        // Gemini 3 and 2.5 Pro cannot disable thinking. The UI explains that
        // "off" selects their lowest supported effort, never a false "none".
        let cannot_disable =
            api.model.starts_with("gemini-3") || api.model.starts_with("gemini-2.5-pro");
        if thinking {
            value["reasoning_effort"] = json!(input.reasoning);
        } else if cannot_disable {
            value["reasoning_effort"] = json!("low");
        } else if api.model.starts_with("gemini-2.5-") {
            value["reasoning_effort"] = json!("none");
        }
    } else if api.vendor == "strata" {
        value["reasoning_effort"] = json!(match input.reasoning.as_str() {
            "low" => "low",
            "medium" => "high",
            "high" => "xhigh",
            _ => "none",
        });
    } else if api.vendor == "qwen" && api.model.starts_with("qwen") {
        value["enable_thinking"] = json!(thinking);
    } else if api.vendor == "kimi" && api.model.starts_with("kimi-k2.6") {
        value["thinking"] = json!({"type":if thinking {"enabled"} else {"disabled"}});
    } else if api.vendor == "openrouter" {
        let model_lower = api.model.to_ascii_lowercase();
        let model_leaf = model_lower.rsplit('/').next().unwrap_or(&model_lower);
        let mandatory_reasoning = model_leaf.starts_with("o1")
            || model_leaf.starts_with("o3")
            || model_leaf.starts_with("o4")
            || model_leaf.contains("deepseek-r1")
            || model_leaf.contains("deepseek-reasoner")
            || model_leaf.contains("qwq")
            || model_leaf.contains("gemini-2.5-pro")
            || model_leaf.contains("gemini-3")
            || model_leaf.contains("thinking")
            || model_leaf.contains("reasoner");
        if thinking {
            value["reasoning"] = json!({
                "effort": match input.reasoning.as_str() {
                    "low" => "low",
                    "medium" => "medium",
                    _ => "high",
                }
            });
        } else if mandatory_reasoning {
            value["reasoning"] = json!({ "effort": "low" });
        } else {
            value["reasoning"] = json!({ "enabled": false });
        }
    } else if api.vendor == "opencode" && !input.reasoning.is_empty() && input.reasoning != "off" {
        value["reasoning_effort"] = json!(input.reasoning);
    }
    let model_lower = api.model.to_ascii_lowercase();
    let model_leaf = model_lower.rsplit('/').next().unwrap_or(&model_lower);
    let is_openai_reasoning_family = model_leaf.starts_with("o1")
        || model_leaf.starts_with("o3")
        || model_leaf.starts_with("o4")
        || model_leaf.starts_with("gpt-5")
        || model_leaf.starts_with("gpt-6");
    let is_always_reasoning = model_leaf.starts_with("o1")
        || model_leaf.starts_with("o3")
        || model_leaf.starts_with("o4");
    let openai_reasoning_active = is_always_reasoning
        || (is_openai_reasoning_family
            && thinking
            && !input.tools
            && !input.web_search);
    let is_claude = api.vendor == "anthropic" || model_leaf.contains("claude");
    let is_gemini = api.vendor == "gemini" || model_leaf.contains("gemini");
    let is_thinking_penalty_blocked = thinking
        && (api.vendor == "deepseek"
            || api.vendor == "kimi"
            || model_leaf.contains("deepseek-r1")
            || model_leaf.contains("deepseek-reasoner"));
    let supports_penalties = !openai_reasoning_active
        && !is_claude
        && !is_gemini
        && !is_thinking_penalty_blocked;

    if !openai_reasoning_active {
        if let Some(temperature) = input.sampling.temperature {
            value["temperature"] = json!(temperature);
        }
        // Anthropic rejects requests that specify both temperature and top_p.
        if let Some(top_p) = input.sampling.top_p
            && !(is_claude && input.sampling.temperature.is_some())
        {
            value["top_p"] = json!(top_p);
        }
        if supports_penalties {
            let dialogue_turns = value["messages"]
                .as_array()
                .map_or(0, |msgs| {
                    msgs.iter()
                        .filter(|m| matches!(m["role"].as_str(), Some("user" | "assistant")))
                        .count()
                });
            let frequency_penalty = input
                .sampling
                .frequency_penalty
                .or_else(|| (dialogue_turns >= 12).then_some(0.15));
            let presence_penalty = input
                .sampling
                .presence_penalty
                .or_else(|| (dialogue_turns >= 12).then_some(0.2));
            if let Some(frequency_penalty) = frequency_penalty {
                value["frequency_penalty"] = json!(frequency_penalty);
            }
            if let Some(presence_penalty) = presence_penalty {
                value["presence_penalty"] = json!(presence_penalty);
            }
        }
    }
    if let Some(max_tokens) = input.sampling.max_tokens {
        if api.vendor == "openai" && is_openai_reasoning_family {
            value["max_completion_tokens"] = json!(max_tokens);
        } else {
            value["max_tokens"] = json!(max_tokens);
        }
    }
    let tools = if input.channel_tools {
        persona::channel_tools(input.tools, input.channel_voice)
    } else {
        let mut tools = persona::tools(input.tools, input.web_search);
        if input.card_tools {
            tools.retain(|tool| matches!(tool["function"]["name"].as_str(), Some("search_web" | "huiyu_drawing" | "huiyu_query" | "huiyu_draw" | "huiyu_vision" | "huiyu_media" | "generate_character_image" | "search_drawing_catalog" | "generate_drawing_batch" | "generate_image_from_reference")));
        }
        tools
    };
    if !tools.is_empty() {
        value["tools"] = Value::Array(tools);
    }
    value
}
pub async fn inspect(client: &Transport, api: &Api) -> Result<Value> {
    let pathname = api
        .pathname
        .strip_suffix("/chat/completions")
        .map(|prefix| format!("{prefix}/models"))
        .unwrap_or_else(|| api.pathname.clone());
    let response = client
        .send(
            target(api, &pathname)?,
            Request {
                body: None,
                key: &api.key,
                session_id: None,
                public_only: false,
                idle: Duration::from_secs(15),
                total: Duration::from_secs(15),
                accept: "application/json",
            },
        )
        .await?;
    let response = transport::success(response, 2 * 1024 * 1024, "API 连接测试返回").await?;
    let data: Value = serde_json::from_slice(
        transport::bounded(response, 2 * 1024 * 1024)
            .await?
            .as_ref(),
    )
    .map_err(|_| Error::stream("INVALID_MODEL_LIST", "模型列表不是有效 JSON"))?;
    let items = data["data"]
        .as_array()
        .or_else(|| data["models"].as_array())
        .ok_or_else(|| Error::stream("INVALID_MODEL_LIST", "接口没有返回模型列表"))?;
    let mut models = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for item in items {
        let id = item
            .as_str()
            .or_else(|| item["id"].as_str())
            .or_else(|| item["name"].as_str())
            .unwrap_or("")
            .trim();
        if id.is_empty()
            || persona::length(id) > 200
            || id.chars().any(char::is_control)
            || (!api.key.is_empty() && id.contains(&api.key))
            || !seen.insert(id)
        {
            continue;
        }
        models.push(id.to_owned());
        if models.len() >= 1000 {
            break;
        }
    }
    let mut value = json!({"ok":true,"online":true,"vendor":api.vendor,"modelCount":models.len(),"models":null});
    value["models"] = Value::Array(models.into_iter().map(Value::String).collect());
    Ok(value)
}
fn target(api: &Api, path: &str) -> Result<url::Url> {
    url::Url::parse(&api.base_url)
        .and_then(|base| base.join(path))
        .map_err(|_| Error::invalid("API 地址格式无效"))
}

#[derive(Default)]
struct Tool {
    id: String,
    name: String,
    args: String,
    thought_signature: Option<String>,
}
#[derive(Default)]
pub struct Decoder {
    vendor: String,
    calls: std::collections::BTreeMap<usize, Tool>,
    reasoning: String,
    pub terminal: bool,
}
impl Decoder {
    pub fn new(vendor: String) -> Self {
        Self {
            vendor,
            ..Self::default()
        }
    }
    pub fn has_tool_calls(&self) -> bool {
        !self.calls.is_empty()
    }
    pub fn decode(&mut self, mut event: Value) -> Result<[Option<Event>; 2]> {
        if let Some(error) = response_error(&event, &self.vendor) {
            return Err(error);
        }
        let Some(choice) = event
            .get_mut("choices")
            .and_then(Value::as_array_mut)
            .and_then(|v| v.first_mut())
        else {
            return Ok([None, None]);
        };
        let source = if choice["delta"]["tool_calls"].is_array() {
            "delta"
        } else {
            "message"
        };
        if let Some(deltas) = choice
            .get_mut(source)
            .and_then(|value| value.get_mut("tool_calls"))
            .and_then(Value::as_array_mut)
        {
            for (position, delta) in deltas.iter_mut().enumerate() {
                let index = match delta.get("index") {
                    None => position,
                    Some(value) => value
                        .as_u64()
                        .or_else(|| value.as_str().and_then(|s| s.parse().ok()))
                        .filter(|v| *v < 8)
                        .ok_or_else(|| Error::stream("STREAM_BUDGET", "工具数量或索引无效"))?
                        as usize,
                };
                if index >= 8 {
                    return Err(Error::stream("STREAM_BUDGET", "工具数量或索引无效"));
                }
                let call = self.calls.entry(index).or_default();
                if let Some(signature) = delta
                    .get_mut("extra_content")
                    .and_then(|value| value.get_mut("google"))
                    .and_then(|value| value.get_mut("thought_signature"))
                {
                    let signature = match signature {
                        Value::String(signature)
                            if !signature.is_empty() && signature.len() <= 64 * 1024 =>
                        {
                            signature
                        }
                        _ => return Err(Error::stream("INVALID_SSE", "工具思考签名格式无效")),
                    };
                    call.thought_signature = Some(std::mem::take(signature));
                }
                if let Some(Value::String(id)) = delta.get_mut("id") {
                    if persona::length(id) > 128 {
                        return Err(Error::stream("STREAM_BUDGET", "工具 ID 超限"));
                    }
                    if !id.is_empty() {
                        call.id = std::mem::take(id);
                    }
                }
                if let Some(function) = delta.get("function") {
                    if function.get("arguments").is_some_and(|v| !v.is_string()) {
                        return Err(Error::stream("INVALID_SSE", "工具参数格式无效"));
                    }
                    let args = function["arguments"].as_str().unwrap_or("");
                    let name_length = match &function["name"] {
                        Value::String(name) => persona::length(name),
                        value => persona::length(&persona::string(value)),
                    };
                    if call.args.len() + args.len() > 65_536
                        || persona::length(&call.name) + name_length > 128
                    {
                        return Err(Error::stream("STREAM_BUDGET", "工具参数超限"));
                    }
                    if let Some(name) = function["name"].as_str() {
                        call.name.push_str(name);
                    }
                    call.args.push_str(args);
                }
            }
        }
        if choice["finish_reason"]
            .as_str()
            .is_some_and(|s| ["stop", "length", "tool_calls", "content_filter"].contains(&s))
        {
            self.terminal = true;
        }
        let mut events = [None, None];
        let reasoning = take_string(
            choice
                .get_mut("delta")
                .and_then(|v| v.get_mut("reasoning_content")),
        )
        .or_else(|| take_string(choice.get_mut("delta").and_then(|v| v.get_mut("reasoning"))))
        .or_else(|| {
            take_string(
                choice
                    .get_mut("message")
                    .and_then(|v| v.get_mut("reasoning_content")),
            )
        })
        .or_else(|| {
            take_string(
                choice
                    .get_mut("message")
                    .and_then(|v| v.get_mut("reasoning")),
            )
        })
        .unwrap_or_default();
        if !reasoning.is_empty() {
            if self.reasoning.len() + reasoning.len() <= 64_000 {
                self.reasoning.push_str(&reasoning);
            }
            events[0] = Some(Event::Reasoning { content: reasoning });
        }
        let content = take_string(choice.get_mut("delta").and_then(|v| v.get_mut("content")))
            .or_else(|| take_string(choice.get_mut("message").and_then(|v| v.get_mut("content"))))
            .or_else(|| take_string(choice.get_mut("text")))
            .unwrap_or_default();
        if !content.is_empty() {
            events[1] = Some(Event::Token { content });
        }
        Ok(events)
    }
    pub fn finish(&mut self) -> Result<Vec<Event>> {
        // Validate the entire batch before publishing any effectful tool request.
        for call in self.calls.values() {
            if call.id.is_empty() || !persona::known_tool(&call.name) {
                return Err(Error::stream("INVALID_SSE", "工具调用不完整"));
            }
            if !serde_json::from_str::<Value>(&call.args).is_ok_and(|v| v.is_object()) {
                return Err(Error::stream("INVALID_SSE", "工具参数不完整"));
            }
        }
        let count = self.calls.len();
        let mut events = Vec::with_capacity(count + 1);
        for (position, (index, call)) in std::mem::take(&mut self.calls).into_iter().enumerate() {
            let reasoning = if position + 1 == count {
                std::mem::take(&mut self.reasoning)
            } else {
                self.reasoning.clone()
            };
            events.push(Event::ToolCall(Box::new(ToolCall {
                index,
                id: call.id,
                name: call.name,
                arguments: call.args,
                reasoning,
                thought_signature: call.thought_signature,
            })));
        }
        events.push(Event::Done);
        Ok(events)
    }
}

fn take_string(value: Option<&mut Value>) -> Option<String> {
    match value? {
        Value::String(value) => Some(std::mem::take(value)),
        Value::Array(items) => {
            let mut out = String::new();
            for item in items.iter_mut() {
                match item {
                    Value::String(s) => out.push_str(s),
                    Value::Object(map) => {
                        let is_text = map
                            .get("type")
                            .and_then(Value::as_str)
                            .is_none_or(|kind| matches!(kind, "text" | "output_text"));
                        if is_text
                            && let Some(Value::String(text)) = map.get_mut("text")
                        {
                            out.push_str(text);
                        }
                    }
                    _ => {}
                }
            }
            (!out.is_empty()).then_some(out)
        }
        _ => None,
    }
}

// Some compatible providers return HTTP 200 with a failed choice and partial text.
// Check before consuming content or declaring completion, including non-streaming calls.
pub fn response_error(value: &Value, vendor: &str) -> Option<Error> {
    let choice = &value["choices"][0];
    let error = value
        .get("error")
        .filter(|error| !error.is_null())
        .or_else(|| choice.get("error").filter(|error| !error.is_null()));
    if error.is_none() && choice["finish_reason"] != "error" {
        return None;
    }
    let error = error.unwrap_or(&Value::Null);
    let status = error["code"]
        .as_u64()
        .filter(|code| (400..600).contains(code))
        .map(|code| code as u16)
        .unwrap_or(503);
    Some(transport::upstream_error(
        status,
        vendor,
        error,
        "API 回复中断",
    ))
}

#[cfg(test)]
mod dry_tests {
    use super::*;
    #[test]
    fn dry_is_restricted_to_the_intended_local_endpoint() {
        let mut api = Api {
            base_url: "http://127.0.0.1:8070".into(), pathname: "/v1/chat/completions".into(),
            model: "huiyu-local".into(), key: String::new(), vendor: "compatible".into(),
        };
        assert!(supports_dry(&api));
        for (vendor, url) in [
            ("openai", "https://api.openai.com"),
            ("gemini", "https://generativelanguage.googleapis.com"),
            ("deepseek", "https://api.deepseek.com"),
            ("compatible", "https://example.org"),
        ] {
            api.base_url = url.into();
            api.vendor = vendor.into();
            assert!(!supports_dry(&api));
        }
        api.base_url = "http://[::1]:8070".into();
        api.pathname = "/wrong".into();
        assert!(!supports_dry(&api));
    }

    #[test]
    fn openrouter_reasoning_payload_respects_mode_and_mandatory_models() {
        let make_api = |model: &str| Api {
            base_url: "https://openrouter.ai/api/v1".into(),
            pathname: "/chat/completions".into(),
            model: model.into(),
            key: "sk-or-test".into(),
            vendor: "openrouter".into(),
        };
        let off_input = Input::plain("qwen/qwen3-32b:free".into(), vec![json!({"role":"user","content":"hi"})]);
        let off_body = payload(off_input, &make_api("qwen/qwen3-32b:free"));
        assert_eq!(off_body["reasoning"], json!({"enabled": false}));

        let mandatory_input = Input::plain("deepseek/deepseek-r1:free".into(), vec![json!({"role":"user","content":"hi"})]);
        let mandatory_body = payload(mandatory_input, &make_api("deepseek/deepseek-r1:free"));
        assert_eq!(mandatory_body["reasoning"], json!({"effort": "low"}));

        let mut high_input = Input::plain("qwen/qwen3-32b:free".into(), vec![json!({"role":"user","content":"hi"})]);
        high_input.reasoning = "high".into();
        let high_body = payload(high_input, &make_api("qwen/qwen3-32b:free"));
        assert_eq!(high_body["reasoning"], json!({"effort": "high"}));

        let mut sampled_input = Input::plain("moonshotai/kimi-k2.5".into(), vec![json!({"role":"user","content":"hi"})]);
        sampled_input.sampling.temperature = Some(0.35);
        sampled_input.sampling.max_tokens = Some(1600);
        let sampled_body = payload(sampled_input, &make_api("moonshotai/kimi-k2.5"));
        let fallback = openrouter_fallback_payload(&sampled_body).expect("openrouter fallback payload");
        assert!(fallback.get("reasoning").is_none());
        assert!(fallback.get("temperature").is_none());
        assert_eq!(fallback["max_tokens"], json!(1600));
        assert_eq!(fallback["model"], json!("moonshotai/kimi-k2.5"));
    }

    #[test]
    fn take_string_handles_structured_text_arrays() {
        let mut value = json!([
            {"type": "text", "text": "hello "},
            {"type": "output_text", "text": "world"},
            {"type": "image_url", "text": "ignored"}
        ]);
        assert_eq!(take_string(Some(&mut value)).as_deref(), Some("hello world"));
    }
}
