# cli-anything-huiyu

跨平台零依赖 CLI 与 Stdio MCP Server（支持 Linux / macOS / Windows，Node.js >= 18.18），用于云端或本机 AI Agent 连接绘遇（HUIYU）桌面主机或 Cloudflare Worker Muse 中转。

## 安装（云端 Linux / 本机通用）

```bash
npm install -g ./cli-anything-huiyu-1.3.0.tgz
```

安装后提供 `cli-anything-huiyu` 和 `huiyu-cli` 两个全局命令。

## 环境变量配置

- **云端远程中转（HTTPS）**：
  ```bash
  export HUIYU_CLI_URL="https://<your-muse-relay>.workers.dev"
  export MUSE_TOKEN="<your-relay-x-token>"
  ```
- **本机 / Tailscale 直连（HTTP）**：
  ```bash
  export HUIYU_CLI_URL="http://127.0.0.1:3211"
  export HUIYU_CLI_TOKEN="<your-64-hex-token>"
  ```

也支持临时通过全局参数 `--url https://...` 覆盖目标地址。

## 常用命令

```bash
cli-anything-huiyu --json doctor
cli-anything-huiyu --json models
cli-anything-huiyu --json catalog --kind character --page-size 10
cli-anything-huiyu --json key
cli-anything-huiyu --json draw --key <batchKey> --model anima-miaomiao-harem-anime-2.9b-sdcpp --prompt "1girl, smile" --wait --out ./out.png
cli-anything-huiyu --json preview <batchKey> --out ./preview.jpg
cli-anything-huiyu --json mcp-config
cli-anything-huiyu mcp
```
