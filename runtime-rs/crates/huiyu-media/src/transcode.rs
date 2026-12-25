use crate::execution::Output;
use huiyu_core::error::{ApiError, Result};
use serde_json::Value;
use std::{path::{Path, PathBuf}, sync::Arc, time::Duration};
use tokio_util::sync::CancellationToken;

fn error(status: u16, code: &str, message: impl Into<String>) -> ApiError {
    ApiError::new(status, code, message)
}
use std::process::Stdio;
use tokio::sync::{Mutex, Semaphore};
#[derive(Default)]
pub struct Ffmpeg {
    processes: Arc<huiyu_core::processes::Processes>,
}
impl Ffmpeg {
    async fn run(&self, args: Vec<String>, cancel: CancellationToken) -> Result<()> {
        let mut command = tokio::process::Command::new("ffmpeg");
        command
            .args(args)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        let mut process = self.processes.spawn(&mut command)?;
        let result = tokio::select! {
            _ = cancel.cancelled() => Err(error(499, "VIDEO_BATCH_CANCELLED", "视频处理已取消")),
            _ = tokio::time::sleep(Duration::from_secs(600)) => Err(error(504, "FFMPEG_TIMEOUT", "视频处理超时")),
            status = process.wait_status() => match status {
                Ok(exit) if exit.success() => Ok(()),
                Ok(_) => Err(error(502, "FFMPEG_FAILED", "ffmpeg 执行失败")),
                Err(error) => Err(error),
            },
        };
        process.stop().await?;
        result
    }
    async fn close(&self) {
        self.processes.close().await
    }
}
pub struct Queue {
    capacity: Arc<Semaphore>,
    serial: Mutex<()>,
    runner: Ffmpeg,
}
impl Queue {
    pub fn new() -> Self {
        Self {
            capacity: Arc::new(Semaphore::new(4)),
            serial: Mutex::new(()),
            runner: Ffmpeg::default(),
        }
    }
    async fn acquire(
        &self,
        cancel: &CancellationToken,
    ) -> Result<(
        tokio::sync::OwnedSemaphorePermit,
        tokio::sync::MutexGuard<'_, ()>,
    )> {
        let _permit = self
            .capacity
            .clone()
            .try_acquire_owned()
            .map_err(|_| error(503, "QUEUE_FULL", "视频处理队列已满"))?;
        let _serial = tokio::select! {lock=self.serial.lock()=>lock,_=cancel.cancelled()=>return Err(error(499,"VIDEO_BATCH_CANCELLED","视频处理已取消"))};
        if cancel.is_cancelled() {
            return Err(error(499, "VIDEO_BATCH_CANCELLED", "视频处理已取消"));
        }
        Ok((_permit, _serial))
    }
    pub async fn run(&self, args: Vec<String>, cancel: CancellationToken) -> Result<()> {
        let _guard = self.acquire(&cancel).await?;
        self.runner.run(args, cancel).await
    }
    async fn compatible(
        &self,
        outputs: &[Output],
        canvas: &Value,
        audio: bool,
        cancel: &CancellationToken,
    ) -> Result<bool> {
        use futures_util::stream::{self, StreamExt};
        use tokio::io::AsyncReadExt;
        let _guard = self.acquire(cancel).await?;
        let mut paths = Vec::with_capacity(outputs.len());
        for output in outputs {
            let Output::File { path, .. } = output else {
                return Ok(false);
            };
            paths.push(path.clone());
        }
        if paths.is_empty() {
            return Ok(false);
        }
        let processes = self.runner.processes.clone();
        let probe_one = |path: PathBuf| {
            let processes = processes.clone();
            let cancel = cancel.clone();
            async move {
                let mut cmd = tokio::process::Command::new("ffprobe");
                cmd.args("-v error -protocol_whitelist file -show_entries stream=codec_type,codec_name,width,height,pix_fmt,sample_aspect_ratio,time_base,r_frame_rate,avg_frame_rate,profile,level,extradata_hash,sample_rate,channel_layout,color_space,color_range,color_transfer,color_primaries:stream_side_data=rotation -show_data_hash sha256 -of json".split_whitespace())
                    .arg(&path)
                    .stdin(Stdio::null())
                    .stdout(Stdio::piped())
                    .stderr(Stdio::null());
                let mut child = match processes.spawn(&mut cmd) {
                    Ok(child) => child,
                    Err(e) if e.code == "PROCESS_UNAVAILABLE" => return Ok(None),
                    Err(e) => return Err(e),
                };
                let mut bytes = Vec::new();
                let status = tokio::select! {
                    _=cancel.cancelled()=>Err(error(499,"VIDEO_BATCH_CANCELLED","视频处理已取消")),
                    _=tokio::time::sleep(Duration::from_secs(30))=>Err(error(504,"FFMPEG_TIMEOUT","视频探测超时")),
                    result=async{
                        if let Some(out)=child.take_output().0 {out.take(65537).read_to_end(&mut bytes).await?;}
                        if bytes.len()>65536{return Ok(false)}
                        Ok(child.wait_status().await?.success())
                    }=>result,
                };
                child.stop().await?;
                if !status? {
                    return Ok(None);
                }
                Ok(serde_json::from_slice::<Value>(&bytes).ok())
            }
        };
        // Probe up to 4 clips concurrently while preserving exact order and validation.
        let mut probed = stream::iter(paths.into_iter().map(probe_one)).buffered(4);
        let mut first: Option<Vec<Value>> = None;
        while let Some(item) = probed.next().await {
            let Some(info) = item? else {
                return Ok(false);
            };
            let Some(tracks) = info["streams"].as_array() else {
                return Ok(false);
            };
            let v = &info["streams"][0];
            if !(1..=2).contains(&tracks.len())
                || v["codec_name"] != "h264"
                || v["width"] != canvas["width"]
                || v["height"] != canvas["height"]
                || v["pix_fmt"] != "yuv420p"
                || v["sample_aspect_ratio"] != "1:1"
                || !v["side_data_list"].is_null()
                || tracks
                    .iter()
                    .any(|s| !s["extradata_hash"].is_string() || !s["time_base"].is_string())
                || ((audio || tracks.len() == 2) && info["streams"][1]["codec_name"] != "aac")
                || first.as_ref().is_some_and(|s| s != tracks)
            {
                return Ok(false);
            }
            first = Some(tracks.clone());
        }
        Ok(first.is_some())
    }
    pub async fn close(&self) {
        self.runner.close().await
    }
}
pub async fn tail(
    queue: &Queue,
    input_path: impl FnOnce(&str) -> Result<PathBuf>,
    result: &Output,
    native: bool,
    cancel: CancellationToken,
) -> Result<String> {
    let Output::File { path, .. } = result else {
        return Err(error(500, "VIDEO_RESULT_INVALID", "视频结果缺少文件"));
    };
    let prefix = if native {
        "huiyu_video_frame"
    } else {
        "aics_video_input"
    };
    let name = format!("{prefix}_{}.png", uuid::Uuid::new_v4().simple());
    let target = input_path(&name)?;
    tokio::fs::create_dir_all(target.parent().unwrap()).await?;
    let mut args = [
        "-y",
        "-sseof",
        "-0.1",
        "-i",
        path.to_str()
            .ok_or_else(|| error(500, "VIDEO_RESULT_INVALID", "视频路径无效"))?,
    ]
    .into_iter()
    .map(str::to_owned)
    .collect::<Vec<_>>();
    if !native {
        args.extend(["-frames:v", "1"].map(str::to_owned));
    }
    // Native H3 links the actual last frame; the image muxer overwrites it until EOF.
    args.extend(["-update", "1", target.to_str().unwrap()].map(str::to_owned));
    if let Err(e) = queue.run(args, cancel).await {
        let _ = tokio::fs::remove_file(target).await;
        return Err(e);
    }
    if !tokio::fs::metadata(&target)
        .await
        .is_ok_and(|m| m.is_file() && m.len() > 0)
    {
        return Err(error(500, "VIDEO_TAIL_FAILED", "尾帧抽取未产生文件"));
    }
    Ok(name)
}
pub async fn concat(
    queue: &Queue,
    outputs_root: &Path,
    id: &str,
    outputs: &[Output],
    canvas: &Value,
    require_audio: bool,
    cancel: CancellationToken,
) -> Result<Output> {
    let root = outputs_root.join("video");
    tokio::fs::create_dir_all(&root).await?;
    let canonical_root = tokio::fs::canonicalize(&root).await?;
    let operation = uuid::Uuid::new_v4().simple().to_string();
    let list = root.join(format!("batch_{id}_{operation}.txt"));
    let pending = root.join(format!(".batch_{id}_{operation}.part.mp4"));
    let target = root.join(format!("batch_{id}_{operation}.mp4"));
    let result = async {

        let mut lines=String::new();for output in outputs{let Output::File{path,..}=output else{return Err(error(500,"VIDEO_RESULT_INVALID","视频结果缺少文件"))};let canonical=tokio::fs::canonicalize(path).await?;if path.to_string_lossy().contains(['\n','\r']) || !canonical.starts_with(&canonical_root){return Err(error(403,"VIDEO_RESULT_INVALID","视频结果超出授权目录"))}lines.push_str(&format!("file '{}'\n",path.to_string_lossy().replace('\'',"'\\''")));}tokio::fs::write(&list,lines).await?;
        let filter=format!("scale={}:{}:force_original_aspect_ratio=decrease,pad={}:{}:(ow-iw)/2:(oh-ih)/2,setsar=1",canvas["width"],canvas["height"],canvas["width"],canvas["height"]);
        let mut attempts=Vec::new();
        if queue.compatible(outputs,canvas,require_audio,&cancel).await? {attempts.push(("copy",true));}
        for audio in [true,false] {
            if !audio && require_audio {break;}
            attempts.extend([("h264_nvenc",audio),("libx264",audio)]);
        }
        let mut attempts=attempts.into_iter().peekable();
        while let Some((codec,audio))=attempts.next(){
            let mut args=["-y","-f","concat","-safe","0","-i",&list.to_string_lossy()].map(str::to_owned).to_vec();
            if require_audio {args.extend(["-map","0:v:0","-map","0:a:0"].map(str::to_owned));}
            if codec=="copy" {args.extend(["-c","copy"].map(str::to_owned));}
            else {
                args.extend(["-vf",&filter,"-c:v",codec,"-pix_fmt","yuv420p"].map(str::to_owned));
                if codec=="h264_nvenc" {args.extend(["-preset","p5","-cq","19","-b:v","0"].map(str::to_owned));}
                else {args.extend(["-preset","medium","-crf","19"].map(str::to_owned));}
                if audio {args.extend(["-c:a","aac","-b:a","192k"].map(str::to_owned));}
                else {args.push("-an".into());}
            }
            args.push(pending.to_string_lossy().into_owned());
            match queue.run(args,cancel.clone()).await {
                Ok(())=>break,
                Err(e) if e.code=="FFMPEG_FAILED" && !cancel.is_cancelled() && attempts.peek().is_some()=>{
                    let _=tokio::fs::remove_file(&pending).await;
                }
                Err(e)=>return Err(e),
            }
        }
        if cancel.is_cancelled(){return Err(error(499,"VIDEO_BATCH_CANCELLED","视频拼接已取消"))}let bytes=tokio::fs::metadata(&pending).await?.len();if bytes==0{return Err(error(500,"BATCH_CONCAT_FAILED","视频拼接失败"))}tokio::fs::rename(&pending,&target).await?;Ok(Output::File{path:target.clone(),mime:"video/mp4".into(),bytes})
    }.await;
    let _ = tokio::fs::remove_file(list).await;
    let _ = tokio::fs::remove_file(pending).await;
    if result.is_err() {
        let _ = tokio::fs::remove_file(target).await;
    }
    result
}
