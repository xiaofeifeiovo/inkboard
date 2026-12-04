use reqwest::{Client, Method, Url};
use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenAiProxyRequest {
    pub base_url: String,
    pub path: String,
    pub method: String,
    #[serde(default)]
    pub api_key: Option<String>,
    pub body: Option<Value>,
}
#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenAiProxyResponse {
    pub status: u16,
    pub content_type: String,
    pub body: String,
}

pub(crate) fn destination(req: &OpenAiProxyRequest) -> Result<(Method, Url), String> {
    let method = match (req.method.as_str(), req.path.as_str()) {
        ("GET", "models") => Method::GET,
        ("POST", "chat/completions") => Method::POST,
        _ => return Err("不支持的 OpenAI 路径或方法".into()),
    };
    let mut url = Url::parse(&req.base_url).map_err(|_| "Base URL 无效")?;
    if !matches!(url.scheme(), "http" | "https")
        || url.host().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err("Base URL 必须是 HTTP(S) 服务地址".into());
    }
    url.path_segments_mut()
        .map_err(|_| "Base URL 无效")?
        .pop_if_empty()
        .extend(req.path.split('/'));
    Ok((method, url))
}
pub(crate) async fn forward(
    client: &Client,
    req: OpenAiProxyRequest,
    method: Method,
    url: Url,
) -> Result<OpenAiProxyResponse, String> {
    let mut request = client.request(method, url);
    if let Some(key) = req.api_key.filter(|s| !s.is_empty()) {
        request = request.bearer_auth(key);
    }
    if let Some(body) = req.body {
        request = request.json(&body);
    }
    let response = request
        .send()
        .await
        .map_err(|e| format!("上游请求失败：{}", e.without_url()))?;
    let status = response.status().as_u16();
    let content_type = response
        .headers()
        .get("content-type")
        .and_then(|h| h.to_str().ok())
        .unwrap_or("application/octet-stream")
        .into();
    let body = response
        .text()
        .await
        .map_err(|e| format!("读取上游响应失败：{}", e.without_url()))?;
    Ok(OpenAiProxyResponse {
        status,
        content_type,
        body,
    })
}
pub async fn forward_openai_request(
    client: &Client,
    req: OpenAiProxyRequest,
) -> Result<OpenAiProxyResponse, String> {
    let (method, url) = destination(&req)?;
    forward(client, req, method, url).await
}
