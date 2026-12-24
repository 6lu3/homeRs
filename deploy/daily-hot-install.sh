#!/bin/bash
# 安装并启用每日热点的定时采集（Ubuntu / systemd）。
# 在云服务器上运行：sudo bash deploy/daily-hot-install.sh
set -e

if [ "$EUID" -ne 0 ]; then
  echo "请用 sudo 运行: sudo bash $0"
  exit 1
fi

if ! command -v python3 >/dev/null 2>&1; then
  echo "未找到 python3，请先安装 Python 3.12 或更高版本。"
  exit 1
fi
PY_VER=$(python3 -c 'import sys; print("%d.%d" % sys.version_info[:2])')
PY_OK=$(python3 -c 'import sys; print(1 if sys.version_info >= (3, 12) else 0)')
if [ "$PY_OK" != "1" ]; then
  echo "当前 Python 版本为 $PY_VER，需要 3.12 或更高版本。"
  exit 1
fi

if ! command -v node >/dev/null 2>&1; then
  echo "未找到 node，请先完成 home-inventory 的云端部署。"
  exit 1
fi

SKILL_DIR="/opt/last30days-skill"
PIN="46bf714b8518c62d0b34a63a703e332022dc89e2"
if [ ! -d "$SKILL_DIR/.git" ]; then
  echo "下载 last30days-skill..."
  git clone https://github.com/mvanhorn/last30days-skill.git "$SKILL_DIR"
fi
git -C "$SKILL_DIR" fetch --quiet origin
git -C "$SKILL_DIR" checkout --quiet "$PIN"

REPO_DIR=$(cd "$(dirname "$0")/.." && pwd)
cp "$REPO_DIR/deploy/home-daily-hot.service" /etc/systemd/system/home-daily-hot.service
cp "$REPO_DIR/deploy/home-daily-hot.timer" /etc/systemd/system/home-daily-hot.timer
systemctl daemon-reload
systemctl enable --now home-daily-hot.timer

echo "手动运行一次采集..."
systemctl start home-daily-hot.service || true
systemctl status home-daily-hot.service --no-pager -l || true
echo "--- 最近日志 ---"
journalctl -u home-daily-hot -n 30 --no-pager || true

echo ""
echo "下一次执行时间："
systemctl list-timers home-daily-hot.timer --no-pager || true
echo ""
echo "可选：在 /etc/systemd/system/home-daily-hot.service 中用 Environment= 增加以下变量，"
echo "然后执行 systemctl daemon-reload && systemctl restart home-daily-hot.timer："
echo "  DAILY_HOT_AI_DOMAIN=AI                 AI 榜的领域词"
echo "  DAILY_HOT_LOOKBACK_DAYS=2              检索窗口（天）"
echo "  DAILY_HOT_TIMEOUT_MS=300000            每榜超时时间（毫秒）"
echo "  DAILY_HOT_SOURCES=reddit,hackernews    仅采集这些来源（传给上游 --search，支持 reddit/hackernews/digg/x）"
echo "查看结果：/opt/home-inventory/data/daily-hot/general.json 与 ai.json"
