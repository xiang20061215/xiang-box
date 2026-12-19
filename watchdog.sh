#!/bin/sh
# 祥盒子 XiangBox 自愈脚本：检查健康接口，挂了就重启 Perl 服务。
# 用法（建议 cron 每 5 分钟跑一次）： sh /path/to/xiangbox-box/watchdog.sh
# 可用环境变量：PORT（默认 8080）、XIANG_BOX_ROOT（默认脚本所在目录）
DIR="${XIANG_BOX_ROOT:-$(cd "$(dirname "$0")" && pwd)}"
PORT="${PORT:-${XIANG_BOX_PORT:-8080}}"
URL="http://127.0.0.1:$PORT/api/health"
LOG="$DIR/watchdog.log"
if curl -fsS --max-time 5 "$URL" >/dev/null 2>&1; then
  exit 0
fi
if ! command -v curl >/dev/null 2>&1; then
  if command -v wget >/dev/null 2>&1 && wget -q -T 5 -O /dev/null "$URL"; then
    exit 0
  fi
fi
echo "$(date '+%F %T') health check failed, restarting server.pl" >> "$LOG"
pkill -f "perl $DIR/server.pl" 2>/dev/null
sleep 1
cd "$DIR" && PORT="$PORT" nohup perl "$DIR/server.pl" > "$DIR/server.log" 2>&1 &
sleep 2
if curl -fsS --max-time 5 "$URL" >/dev/null 2>&1; then
  echo "$(date '+%F %T') restarted ok" >> "$LOG"
else
  echo "$(date '+%F %T') restart FAILED, check server.log" >> "$LOG"
  exit 1
fi
