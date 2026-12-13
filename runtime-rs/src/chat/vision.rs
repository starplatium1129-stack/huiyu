use super::*;
use super::settings::Settings;
use base64::{Engine as _, engine::general_purpose::STANDARD};
use tokio_util::sync::CancellationToken;

enum Destination {
    ChatGpt {
        client_id: String,
        model: String,
        label: String,
    },
    Api(validation::Api),
}

pub(crate) struct VisionRoute(Destination);

impl VisionRoute {
    pub(crate) fn provider(&self) -> &'static str {
        match self.0 {
            Destination::ChatGpt { .. } => "chatgpt",
            Destination::Api(_) => "api",
        }
    }

    pub(crate) fn model(&self) -> &str {
        match &self.0 {
            Destination::ChatGpt { model, .. } => model,
            Destination::Api(api) => &api.model,
        }
    }

    /// Stable, secret-free cache scope identifier for this vision route.
    pub(crate) fn cache_identity(&self) -> String {
        match &self.0 {
            Destination::ChatGpt { model, .. } => format!("chatgpt:{model}"),
            Destination::Api(api) => {
                use sha2::{Digest, Sha256};
                let endpoint = format!("{}{}", api.base_url, api.pathname);
                let hash = format!("{:x}", Sha256::digest(endpoint.as_bytes()));
                format!("api:{}:{}", api.model, &hash[..16])
            }
        }
    }

    pub(crate) fn status(route: Option<&Self>) -> Value {
        let Some(route) = route else {
            return json!({"available":false,"provider":null,"model":null,"label":null});
        };
        let label = match &route.0 {
            Destination::ChatGpt { label, .. } => label,
            Destination::Api(api) => &api.model,
        };
        json!({"available":true,"provider":route.provider(),"model":route.model(),"label":label})
    }
}

fn vision_header(headers: &HeaderMap) -> Option<Value> {
    let header = headers.get("x-aics-interrogate-api")?;
    if header.as_bytes().len() > 8192 {
        return None;
    }
    let bytes = STANDARD.decode(header.as_bytes()).ok()?;
    serde_json::from_slice(&bytes).ok()
}

async fn host_vision_route(settings: &Settings) -> Option<VisionRoute> {
    let api = settings.read_host().await?;
    let target = url::Url::parse(&api.base_url).ok()?.join(&api.pathname).ok()?;
    validation::api(&json!({
        "baseUrl":target.as_str(), "model":api.model, "apiKey":api.key,
    })).ok()?;
    Some(VisionRoute(Destination::Api(api)))
}

impl ChatService {
    async fn chatgpt_vision_route(&self, settings: &Settings) -> Option<VisionRoute> {
        let (client_id, model, label) = self.client.chatgpt.vision_selection(settings).await?;
        Some(VisionRoute(Destination::ChatGpt {
            client_id,
            model,
            label,
        }))
    }

    pub(crate) async fn vision_route(
        &self,
        app: &AppState,
        headers: &HeaderMap,
    ) -> Option<VisionRoute> {
        let settings = self.settings(app).await;
        if let Some(route) = self.chatgpt_vision_route(settings).await {
            return Some(route);
        }
        if let Some(route) = host_vision_route(settings).await {
            return Some(route);
        }
        let data = vision_header(headers)?;
        validation::api(&data)
            .ok()
            .map(|api| VisionRoute(Destination::Api(api)))
    }

    /// The atelier opted into the current room route, not a ranked list of
    /// other configured accounts that may receive the image.
    pub(crate) async fn room_vision_route(
        &self,
        app: &AppState,
        headers: &HeaderMap,
    ) -> Option<VisionRoute> {
        let data = vision_header(headers)?;
        let settings = self.settings(app).await;
        match data["route"].as_str()? {
            "chatgpt" => self.chatgpt_vision_route(settings).await,
            "host-api" => host_vision_route(settings).await,
            "personal-api" => validation::api(&data)
                .ok()
                .map(|api| VisionRoute(Destination::Api(api))),
            _ => None,
        }
    }

    pub(crate) async fn vision_complete(
        self: &Arc<Self>,
        app: &AppState,
        route: VisionRoute,
        messages: Vec<Value>,
        cancel: &CancellationToken,
    ) -> crate::error::Result<String> {
        let work = async {
            running(app)?;
            let admission = request_body::admit(cancel).await?;
            let settings = self.settings(app).await;
            let mut input = validation::Input::plain(route.model().to_owned(), messages);
            let prepared = match route.0 {
                Destination::ChatGpt { client_id, .. } => {
                    input.reasoning = "low".into();
                    responses::prepare(
                        &self.client,
                        settings,
                        input,
                        Some(&client_id),
                        Some(&admission),
                        cancel,
                    )
                    .await?
                }
                Destination::Api(api) => {
                    input.api = Some(validation::ApiSource::Personal(api));
                    let managed = app.control.as_ref().map(|control| control.llama_auth());
                    compatible::prepare(
                        &self.client.transport,
                        settings,
                        input,
                        false,
                        managed.as_ref(),
                        Some(&admission),
                        cancel,
                    )
                    .await?
                }
            };
            stream::collect_vision(prepared, cancel.clone()).await
        };
        tokio::select! {
            biased;
            _ = cancel.cancelled() => Err(crate::error::ApiError::new(499, "ABORT_ERR", "视觉协同已取消")),
            result = work => result.map_err(|error| crate::error::ApiError::new(error.status.as_u16(), error.code, error.message)),
        }
    }
}
