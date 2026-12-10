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

CREW_CLI_VERSION=2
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
  crew pass <chat>           群聊里轮到你、但没有新内容时用
  crew need <chat> <问题> --option <选项> --option <选项> [...]
                             需要用户拍板时发一张决策卡片（2–6 个选项，每个一行）；发出后结束本次处理，不要等回答

例：
  crew say dm-fixer "修好了，测试全过"
  crew say dm-fixer - <<'MSG'
  ## 结果
  ...
  MSG
  crew need room-ab12cd34 "先修哪个？" --option "登录超时" --option "导出乱码"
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

NL=$(printf '\nx')
NL=${NL%x}
CR=$(printf '\r')

# 检查 chat 与环境变量，设置 chat、bot、dir
check_chat() {
  chat=$1
  case $chat in
    dm-[a-z0-9]* | room-[a-z2-7]*) ;;
    *) die "chat 格式不对：$chat（应形如 dm-xxx 或 room-xxxxxxxx）" ;;
  esac
  case $chat in *[!a-z0-9-]*) die "chat 格式不对：$chat" ;; esac
  [ ${#chat} -le 30 ] || die "chat 太长：$chat"
  bot=${CREW_BOT:-}
  [ -n "$bot" ] || die "没有 CREW_BOT 环境变量：这个终端不是 Crew 启动的"
  case $bot in [a-z0-9]*) ;; *) die "CREW_BOT 格式不对：$bot" ;; esac
  case $bot in *[!a-z0-9-]*) die "CREW_BOT 格式不对：$bot" ;; esac
  [ ${#bot} -le 27 ] || die "CREW_BOT 太长：$bot"
  [ -n "${HOME:-}" ] || die "没有 HOME"
  dir=$HOME/.crew/outbox/$bot
}

# 群回合标记：Server 开回合前写 `<chat> <cycleId> <turnId>`；发往同一个 chat 的消息带上 turn 头
turn_header() {
  f=$HOME/.crew/turn/$bot
  [ -f "$f" ] || return 0
  tchat= tcycle= tturn=
  read -r tchat tcycle tturn < "$f" 2>/dev/null || [ -n "$tchat" ] || return 0
  [ "$tchat" = "$chat" ] || return 0
  case $tcycle in '' | *[!A-Za-z0-9_-]*) return 0 ;; esac
  case $tturn in '' | *[!A-Za-z0-9_-]*) return 0 ;; esac
  printf 'turn: %s %s\n' "$tcycle" "$tturn"
}

# 建临时文件并写头部。$1 = type，$2（可选）= 额外头部行所在的文件（已校验，每行一个头部）
begin_msg() {
  mtype=$1
  extra=${2:-}
  mkdir -p "$dir" || die "无法创建 $dir"
  chmod 700 "$HOME/.crew" "$HOME/.crew/outbox" "$dir" || die "无法设置 $dir 的权限"
  tmp=$(mktemp "$dir/.tmp.XXXXXXXX") || die "无法创建临时文件"
  trap 'rm -f "$tmp" ${extra:+"$extra"}' EXIT
  trap 'rm -f "$tmp" ${extra:+"$extra"}; exit 130' HUP INT TERM
  sent_at=$(date -u +%Y-%m-%dT%H:%M:%SZ) || die "date 失败"
  {
    printf 'chat: %s\nts: %s\n' "$chat" "$sent_at"
    [ "$mtype" = say ] || printf 'type: %s\n' "$mtype"
    turn_header
    [ -z "$extra" ] || cat "$extra"
    printf '\n'
  } > "$tmp" || die "写入失败"
  head_size=$(file_size "$tmp") || die "无法读取文件大小"
}

# 改名成正式文件、提醒 Server，打印 id
commit_msg() {
  t=$(id_time) || die "取时间失败"
  r=$(rand16) || die "取随机数失败"
  id="${t}Z-$r"
  mv "$tmp" "$dir/$id.msg" || die "保存失败"
  trap - EXIT HUP INT TERM
  notify
}

body_size() {
  total=$(file_size "$tmp") || die "无法读取文件大小"
  printf '%s' $((total - head_size))
}

cmd_say() {
  [ $# -eq 2 ] || usage
  check_chat "$1"
  text=$2
  begin_msg say
  if [ "$text" = - ]; then
    # 最多读上限 +1 字节：超长的输入不会先写满磁盘
    head -c $((MAX_BYTES + 1)) >> "$tmp" || die "从 stdin 读取正文失败"
  else
    printf '%s' "$text" >> "$tmp" || die "写入失败"
  fi
  body=$(body_size)
  [ "$body" -gt 0 ] || die "正文为空"
  [ "$body" -le "$MAX_BYTES" ] || die "正文 $body 字节，超过上限 $MAX_BYTES；请精简，或把长内容写进文件后告诉用户路径"
  commit_msg
  printf '已保存 %s，会送达，不要重发。\n' "$id"
}

cmd_pass() {
  [ $# -eq 1 ] || usage
  check_chat "$1"
  begin_msg pass
  commit_msg
  printf '已记录：这次不发言。\n'
}

cmd_need() {
  [ $# -ge 1 ] || usage
  check_chat "$1"
  shift
  [ -n "${TMPDIR:-}" ] || TMPDIR=/tmp
  opts=$(mktemp "$TMPDIR/crew-need.XXXXXXXX") || die "无法创建临时文件"
  trap 'rm -f "$opts"' EXIT
  question=
  n=0
  while [ $# -gt 0 ]; do
    case $1 in
      --option)
        [ $# -ge 2 ] || die "--option 后面要跟选项内容"
        case $2 in *"$NL"* | *"$CR"*) die "选项不能包含换行：$2" ;; esac
        [ -n "$2" ] || die "选项不能为空"
        printf 'option: %s\n' "$2" >> "$opts" || die "写入失败"
        n=$((n + 1))
        shift 2
        ;;
      *)
        [ -z "$question" ] || die "问题只能有一个（多出来的参数：$1）；选项用 --option"
        question=$1
        shift
        ;;
    esac
  done
  [ -n "$question" ] || die "缺少问题"
  [ "$n" -ge 2 ] && [ "$n" -le 6 ] || die "选项要 2–6 个（现在 $n 个）"
  [ ${#question} -le 4096 ] || die "问题太长"
  begin_msg need "$opts"
  printf '%s' "$question" >> "$tmp" || die "写入失败"
  commit_msg
  rm -f "$opts"
  printf '已发出决策卡片 %s。现在结束本次处理，不要等回答：用户回答后会在新的消息里告诉你。\n' "$id"
}

[ $# -ge 1 ] || usage
cmd=$1
shift
case $cmd in
  say) cmd_say "$@" ;;
  pass) cmd_pass "$@" ;;
  need) cmd_need "$@" ;;
  version) printf '%s\n' "$CREW_CLI_VERSION" ;;
  -h | --help | help) usage ;;
  *) die "未知命令：$cmd（支持 say、pass、need）" ;;
esac
