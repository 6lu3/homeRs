#!/usr/bin/env bash
# 安装 AI 视频模块运行依赖（FFmpeg、中文字体）、数据目录、环境变量与 systemd drop-in。
# 用法：在项目目录内执行  sudo bash deploy/ai-video-install.sh
set -euo pipefail

APP_DIR="$(cd "$(dirname "$0")/.." && pwd)"
ENV_DIR=/etc/home-inventory
ENV_FILE="$ENV_DIR/ai-video.env"
DROPIN_DIR=/etc/systemd/system/home-inventory.service.d
SERVICE=home-inventory

if [[ $EUID -ne 0 ]]; then echo "请用 sudo 运行：sudo bash deploy/ai-video-install.sh"; exit 1; fi

# 1. 安装 FFmpeg 与中文字体（drawtext 水印需要字体文件）
if command -v apt-get >/dev/null 2>&1; then
  echo "正在安装 ffmpeg 与 fonts-noto-cjk……"
  apt-get update -qq
  apt-get install -y -qq ffmpeg fonts-noto-cjk >/dev/null
elif command -v dnf >/dev/null 2>&1; then
  dnf install -y ffmpeg google-noto-sans-cjk-fonts >/dev/null
else
  echo "未识别的包管理器，请手动安装 ffmpeg 与中文字体（如 fonts-noto-cjk）"
fi
command -v ffmpeg >/dev/null || { echo "✘ 未找到 ffmpeg，请先安装"; exit 1; }
echo "✔ ffmpeg: $(ffmpeg -version | head -1)"

# 2. 数据目录
SERVICE_USER="$(systemctl show -p User --value "$SERVICE" 2>/dev/null || true)"
SERVICE_USER="${SERVICE_USER:-${SUDO_USER:-$(id -un)}}"
mkdir -p "$APP_DIR/data/ai-video/videos" "$APP_DIR/data/ai-video/tmp"
chown -R "$SERVICE_USER":"$SERVICE_USER" "$APP_DIR/data/ai-video"
chmod 750 "$APP_DIR/data/ai-video"
echo "✔ 数据目录：$APP_DIR/data/ai-video"

# 3. 环境变量文件（仅 root 可读，不提交仓库）
mkdir -p "$ENV_DIR"
if [[ ! -f "$ENV_FILE" ]]; then
  cp "$APP_DIR/.env.example" "$ENV_FILE"
  SECRET="$(openssl rand -hex 32 2>/dev/null || node -e "console.log(require('crypto').randomBytes(32).toString('hex'))")"
  sed -i "s|^AI_VIDEO_SIGN_SECRET=.*|AI_VIDEO_SIGN_SECRET=$SECRET|" "$ENV_FILE"
  chmod 600 "$ENV_FILE"
  echo "✔ 已生成 $ENV_FILE（权限 600）"
  echo "⚠ 部署后推荐登录网站 →「设置」→「AI 设置」添加中转站并选择给「AI 创作」，立即生效。"
  echo "  也可以编辑 $ENV_FILE 填入 AI_VIDEO_API_KEY 后重启服务（页面未配置时生效）。"
else
  chmod 600 "$ENV_FILE"
  echo "✔ 保留已有 $ENV_FILE"
fi

# 4. systemd drop-in
mkdir -p "$DROPIN_DIR"
cp "$APP_DIR/deploy/home-inventory-ai-video.conf" "$DROPIN_DIR/ai-video.conf"
systemctl daemon-reload
if systemctl list-unit-files | grep -q "^$SERVICE.service"; then
  systemctl restart "$SERVICE"
  sleep 1
  systemctl --no-pager --lines=5 status "$SERVICE" || true
fi

# 5. 健康检查
sleep 1
echo
echo "健康检查："
curl -fsS http://127.0.0.1:${PORT:-3000}/api/ai-video/health || echo "（服务未启动或端口不是 3000，请检查 systemctl status $SERVICE）"
echo
echo "完成！"
echo "  1) 打开 http://<站点>/ 登录 → 设置 → AI 设置，添加中转站并给「AI 创作」选择它"
echo "     （或编辑 $ENV_FILE 填入 AI_VIDEO_API_KEY 后 sudo systemctl restart $SERVICE）"
echo "  2) 从首页「AI 创作」进入"
echo "  日志：journalctl -u $SERVICE -f"
