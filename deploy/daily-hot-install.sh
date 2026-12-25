#!/bin/bash
# 安装并启用每日热点的定时采集（Ubuntu / systemd）。
# 在云服务器上运行：sudo bash deploy/daily-hot-install.sh
set -e

if [ "$EUID" -ne 0 ]; then
  echo "请用 sudo 运行: sudo bash $0"
  exit 1
fi

# 选择 Python 3.12+：优先环境变量 LAST30DAYS_PYTHON，其次常见的命令名。
PY_BIN=""
for cand in "${LAST30DAYS_PYTHON:-}" python3 python3.13 python3.12 python3.14; do
  [ -n "$cand" ] || continue
  command -v "$cand" >/dev/null 2>&1 || continue
  if "$cand" -c 'import sys; raise SystemExit(0 if sys.version_info >= (3, 12) else 1)'; then
    PY_BIN="$cand"
    break
  fi
done
if [ -z "$PY_BIN" ]; then
  echo "未找到 Python 3.12 或更高版本（当前 python3：$(python3 --version 2>&1 || echo '未安装')）。"
  echo "可先安装后重跑本脚本，任选其一："
  echo "  apt：sudo apt install python3.12（新系统）或添加 deadsnakes PPA 后安装 python3.12"
  echo "  uv：curl -LsSf https://astral.sh/uv/install.sh | sh && ~/.local/bin/uv python install 3.12"
  echo "如果装好的命令不在 PATH 或名字不同，请指定路径："
  echo "  sudo LAST30DAYS_PYTHON=/path/to/python3.12 bash deploy/daily-hot-install.sh"
  exit 1
fi
PY_PATH=$(command -v "$PY_BIN")
echo "使用 Python：$PY_PATH ($("$PY_PATH" --version 2>&1))"

if ! command -v node >/dev/null 2>&1; then
  echo "未找到 node，请先完成 home-inventory 的云端部署。"
  exit 1
fi

# 上游发现结果不足 10 条时会用 Hacker News 接口自动补足，不依赖 Digg/Reddit。
# 如果服务器能访问 Digg，可手动安装 digg-pp-cli 到 /root/.local/bin（服务 PATH 已包含该目录）。
if [ -x /root/.local/bin/digg-pp-cli ] || command -v digg-pp-cli >/dev/null 2>&1; then
  echo "检测到可选的 digg-pp-cli，发现模式会在 Digg 可访问时尝试使用它。"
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
sed "s|LAST30DAYS_PYTHON=python3|LAST30DAYS_PYTHON=$PY_PATH|" \
  "$REPO_DIR/deploy/home-daily-hot.service" > /etc/systemd/system/home-daily-hot.service
cp "$REPO_DIR/deploy/home-daily-hot.timer" /etc/systemd/system/home-daily-hot.timer
cp "$REPO_DIR/deploy/home-daily-hot-domestic.service" /etc/systemd/system/home-daily-hot-domestic.service
cp "$REPO_DIR/deploy/home-daily-hot-domestic.timer" /etc/systemd/system/home-daily-hot-domestic.timer
systemctl daemon-reload
systemctl enable --now home-daily-hot.timer home-daily-hot-domestic.timer

echo "手动运行一次国内热点采集..."
systemctl start home-daily-hot-domestic.service || true
systemctl status home-daily-hot-domestic.service --no-pager -l || true
echo "--- 国内热点最近日志 ---"
journalctl -u home-daily-hot-domestic -n 30 --no-pager || true

echo ""
echo "手动运行一次综合热点与 AI 科技采集（可能需要几分钟）..."
systemctl start home-daily-hot.service || true
systemctl status home-daily-hot.service --no-pager -l || true
echo "--- 综合/AI 最近日志 ---"
journalctl -u home-daily-hot -n 30 --no-pager || true

echo ""
echo "下一次执行时间（国内热点每 30 分钟；综合热点与 AI 科技每天北京时间 08:00）："
systemctl list-timers home-daily-hot.timer home-daily-hot-domestic.timer --no-pager || true
echo ""
echo "可选：在对应 service 文件中用 Environment= 增加以下变量，"
echo "然后执行 systemctl daemon-reload && systemctl restart home-daily-hot.timer home-daily-hot-domestic.timer："
echo "  DAILY_HOT_AI_DOMAIN=AI                 AI 榜的领域词"
echo "  DAILY_HOT_LOOKBACK_DAYS=2              检索窗口（天）"
echo "  DAILY_HOT_TIMEOUT_MS=300000            每榜超时时间（毫秒）"
echo "  DAILY_HOT_SOURCES=reddit,hackernews    仅采集这些来源（传给上游 --search，支持 reddit/hackernews/digg/x）"
echo "  DAILY_HOT_60S_BASE=https://60s.viki.moe   国内热点 60s API 地址"
echo "  DAILY_HOT_60S_TIMEOUT_MS=15000            国内热点单个请求超时（毫秒）"
echo "  DAILY_HOT_60S_DELAY_MS=5000               国内热点平台间请求间隔（毫秒）"
echo "查看结果：/opt/home-inventory/data/daily-hot/ 下的 domestic.json、general.json 与 ai.json"
