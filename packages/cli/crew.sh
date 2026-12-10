#!/bin/sh
# crew — Crew bot 侧 CLI（docs/design.md 4.2）。
# 由 Crew Server 写到 $HOME/.crew/bin/crew，每次起 bot 时覆盖，不要手改。
# 只依赖 POSIX sh、mkdir、chmod、mv、mktemp、od、tr、wc、date；curl、perl 可选。
# 消息先原子写进 $HOME/.crew/outbox/$CREW_BOT/<id>.msg，再（可选地）提醒 Server 来拉；
# 写进 outbox 就算成功，Server 暂时连不上也会自动送达。
set -u
umask 077
LC_ALL=C
export LC_ALL

CREW_CLI_VERSION=1
MAX_BYTES=262144

die() {
  printf 'crew: %s\n' "$*" >&2
  exit 2
}

usage() {
  cat >&2 <<'EOF'
用法：
  crew say <chat> <正文>
  crew say <chat> -          从 stdin 读正文（长文、多行、含引号时用这个）

例：
  crew say dm-fixer "修好了，测试全过"
  crew say dm-fixer - <<'MSG'
  ## 结果
  ...
  MSG
EOF
  exit 2
}

NS9='[0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]'
STAMP='[0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]T[0-9][0-9][0-9][0-9][0-9][0-9]'

# UTC 时间，精确到纳秒：YYYYMMDDTHHMMSS.NNNNNNNNN。秒和纳秒取自同一个时间点。
id_time() {
  t=$(date -u +%Y%m%dT%H%M%S.%N 2>/dev/null) || t=
  # shellcheck disable=SC2254
  case $t in $STAMP.$NS9) printf '%s' "$t"; return 0 ;; esac
  t=$(perl -MPOSIX=strftime -MTime::HiRes=time -e '$t = time; printf "%s.%09d", strftime("%Y%m%dT%H%M%S", gmtime(int $t)), ($t - int $t) * 1e9' 2>/dev/null) || t=
  # shellcheck disable=SC2254
  case $t in $STAMP.$NS9) printf '%s' "$t"; return 0 ;; esac
  t=$(date -u +%Y%m%dT%H%M%S) || return 1
  printf '%s.000000000' "$t"
}

rand16() {
  r=$(od -An -N8 -tx1 /dev/urandom | tr -dc '0-9a-f') || return 1
  [ ${#r} -eq 16 ] || return 1
  printf '%s' "$r"
}

file_size() {
  s=$(wc -c < "$1" | tr -dc '0-9') || return 1
  [ -n "$s" ] || return 1
  printf '%s' "$s"
}

notify() {
  [ -n "${CREW_URL:-}" ] && [ -n "${CREW_TOKEN:-}" ] || return 0
  command -v curl >/dev/null 2>&1 || return 0
  # 后台发，结果不管；token 从 stdin 传给 curl，不出现在进程参数里。
  (
    printf 'header = "Authorization: Bearer %s"\n' "$CREW_TOKEN" |
      curl -sS -o /dev/null --connect-timeout 3 --max-time 5 -X POST -K - "$CREW_URL/bot/notify" >/dev/null 2>&1 &
  ) </dev/null >/dev/null 2>&1
  return 0
}

cmd_say() {
  [ $# -eq 2 ] || usage
  chat=$1
  text=$2
  case $chat in
    dm-[a-z0-9]*) ;;
    *) die "chat 格式不对：$chat（应形如 dm-xxx）" ;;
  esac
  case $chat in *[!a-z0-9-]*) die "chat 格式不对：$chat" ;; esac
  bot=${CREW_BOT:-}
  [ -n "$bot" ] || die "没有 CREW_BOT 环境变量：这个终端不是 Crew 启动的"
  case $bot in [a-z0-9]*) ;; *) die "CREW_BOT 格式不对：$bot" ;; esac
  case $bot in *[!a-z0-9-]*) die "CREW_BOT 格式不对：$bot" ;; esac
  [ ${#bot} -le 27 ] || die "CREW_BOT 太长：$bot"
  [ ${#chat} -le 30 ] || die "chat 太长：$chat"
  [ -n "${HOME:-}" ] || die "没有 HOME"

  dir=$HOME/.crew/outbox/$bot
  mkdir -p "$dir" || die "无法创建 $dir"
  chmod 700 "$HOME/.crew" "$HOME/.crew/outbox" "$dir" || die "无法设置 $dir 的权限"

  tmp=$(mktemp "$dir/.tmp.XXXXXXXX") || die "无法创建临时文件"
  trap 'rm -f "$tmp"' EXIT
  trap 'rm -f "$tmp"; exit 130' HUP INT TERM

  sent_at=$(date -u +%Y-%m-%dT%H:%M:%SZ) || die "date 失败"
  printf 'chat: %s\nts: %s\n\n' "$chat" "$sent_at" > "$tmp" || die "写入失败"
  head_size=$(file_size "$tmp") || die "无法读取文件大小"
  if [ "$text" = - ]; then
    # 最多读上限 +1 字节：超长的输入不会先写满磁盘
    head -c $((MAX_BYTES + 1)) >> "$tmp" || die "从 stdin 读取正文失败"
  else
    printf '%s' "$text" >> "$tmp" || die "写入失败"
  fi
  total=$(file_size "$tmp") || die "无法读取文件大小"
  body=$((total - head_size))
  [ "$body" -gt 0 ] || die "正文为空"
  [ "$body" -le "$MAX_BYTES" ] || die "正文 $body 字节，超过上限 $MAX_BYTES；请精简，或把长内容写进文件后告诉用户路径"

  t=$(id_time) || die "取时间失败"
  r=$(rand16) || die "取随机数失败"
  id="${t}Z-$r"
  mv "$tmp" "$dir/$id.msg" || die "保存失败"
  trap - EXIT HUP INT TERM

  notify
  printf '已保存 %s，会送达用户，不要重发。\n' "$id"
}

[ $# -ge 1 ] || usage
cmd=$1
shift
case $cmd in
  say) cmd_say "$@" ;;
  version) printf '%s\n' "$CREW_CLI_VERSION" ;;
  -h | --help | help) usage ;;
  *) die "未知命令：$cmd（P1 只支持 say）" ;;
esac
