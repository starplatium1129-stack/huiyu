use serde_json::{Value,json};
use tauri::{Manager,WebviewWindow};
use tauri_plugin_dialog::DialogExt;

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StudioVideoSave {
    project_id: String,
    export_id: String,
    version_id: String,
    runtime_epoch: String,
}

/// File paths originate only from the native picker, never renderer arguments.
#[tauri::command]
pub async fn workspace_portable_backup(window: WebviewWindow, action: String, operation_id: String, backup_id: Option<String>, workspace_id: Option<String>, studio_video: Option<StudioVideoSave>) -> Result<Value,String> {
    use crate::i18n::tr;
    if window.label() != "atelier" { return Err(tr("备份操作只能在主工作台执行", "Backup actions are only allowed from the main Studio window.", "バックアップ操作はメインスタジオウィンドウからのみ実行できます。").into()); }
    let app = window.app_handle().clone();
    let url = window.url().map_err(|error|error.to_string())?;
    if !crate::main_shared::is_gateway_origin(&app,&url) { return Err(tr("备份来源未授权", "Unauthorized backup origin.", "バックアップ元が認証されていません。").into()); }
    if !matches!(action.as_str(),"export"|"import"|"status"|"cancel"|"activate"|"export-images"|"save-studio-video") { return Err(tr("不支持的文件操作", "Unsupported file action.", "サポートされていないファイル操作です。").into()); }
    if action == "save-studio-video" && (studio_video.is_none() || workspace_id.is_none()) {
        return Err(tr("成片或工作区编号缺失", "Missing video or workspace ID.", "動画またはワークスペース ID が不足しています。").into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let path = match action.as_str() {
            "export" => app.dialog().file()
                .set_title(tr("保存完整工作区备份", "Save Full Workspace Backup", "ワークスペース完全バックアップを保存"))
                .add_filter(tr("绘遇备份", "HUIYU Backup", "HUIYU バックアップ"), &["huiyu"])
                .set_file_name(tr("绘遇工作区.huiyu", "huiyu-workspace.huiyu", "huiyu-workspace.huiyu"))
                .blocking_save_file(),
            "import" => app.dialog().file()
                .set_title(tr("选择完整工作区备份", "Select Full Workspace Backup", "ワークスペース完全バックアップを選択"))
                .add_filter(tr("绘遇备份", "HUIYU Backup", "HUIYU バックアップ"), &["huiyu"])
                .blocking_pick_file(),
            "save-studio-video" => app.dialog().file()
                .set_title(tr("保存成片", "Save Video", "動画を保存"))
                .add_filter(tr("MP4 视频", "MP4 Video", "MP4 動画"), &["mp4"])
                .set_file_name(tr("绘遇成片.mp4", "huiyu-video.mp4", "huiyu-video.mp4"))
                .blocking_save_file(),
            "export-images" => app.dialog().file()
                .set_title(tr("选择作品原图导出目录", "Choose Original Artwork Export Folder", "作品原画のエクスポート先フォルダを選択"))
                .blocking_pick_folder(),
            _ => None,
        };
        if matches!(action.as_str(),"export"|"import"|"export-images"|"save-studio-video") && path.is_none() { return Ok(json!({"cancelled":true})); }
        let path = path.map(|path|path.into_path().map_err(|error|error.to_string())).transpose()?;
        let source = app.state::<crate::state::AppState>().paths.source_profile_id.clone();
        let mut request = json!({
            "action":match action.as_str() {"export"=>"portable-export","export-images"=>"artwork-export","save-studio-video"=>"studio-video-save","import"=>"portable-import","activate"=>"portable-activate","status"=>"operation-status",_=>"operation-cancel"},
            "windowId":"atelier","origin":url.origin().ascii_serialization(),"sourceProfileId":source,
            "operationId":operation_id,"backupId":backup_id,"workspaceId":workspace_id,"path":path,
        });
        if let Some(video) = studio_video {
            request["projectId"] = json!(video.project_id);
            request["exportId"] = json!(video.export_id);
            request["versionId"] = json!(video.version_id);
            request["runtimeEpoch"] = json!(video.runtime_epoch);
        }
        let response = app.state::<crate::gateway::GatewaySupervisor>().host_request(request)?.ok_or_else(|| tr("本机运行时不可用", "Local runtime is unavailable.", "ローカルランタイムが利用できません。").to_string())?;
        Ok(response.payload)
    }).await.map_err(|error|error.to_string())?
}
