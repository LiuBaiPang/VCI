#!__PREFIX__/bin/bash
# ============================================================
# vci-pkg —— VCI 内置包管理器（apt/dpkg 替代品）
#
# 原理：解析镜像站 Packages 索引 → 递归解析依赖 → 下载 .deb
#       → dpkg-deb 解包到 $PREFIX → 本地已装记录。
#
# 为什么不能直接用 apt：apt/dpkg 二进制在编译时硬编码了
# /data/data/com.termux/files/usr，无论本机是否安装 Termux
# （没装=路径不存在；装了=700 权限拒绝），都读不到配置 → 瘫痪。
# vci-pkg 完全不碰那条路径，有/无 Termux 表现一致。
# ============================================================
set -uf

PREFIX="__PREFIX__"
MIRROR_FILE="$PREFIX/etc/vci-pkg-mirror"
MIRROR="$(head -n1 "$MIRROR_FILE" 2>/dev/null | tr -d ' \r\t')"
[ -n "$MIRROR" ] || MIRROR="https://mirrors.tuna.tsinghua.edu.cn/termux/apt/termux-main"
MIRROR="${MIRROR%/}"
ARCH="__ARCH__"
DB="$PREFIX/var/vci-pkg"

# curl 的 CA 证书路径硬编码在二进制里（/data/data/com.termux/...，本机读不到）。
# App exec 已注入 CURL_CA_BUNDLE；此处兜底默认值，保证脚本脱离 App 环境单跑时 HTTPS 仍可用。
export CURL_CA_BUNDLE="${CURL_CA_BUNDLE:-$PREFIX/etc/tls/cert.pem}"
IDX="$DB/Packages"
DL="${VCI_SHARED:-$PREFIX/tmp}/dl/vci-pkg"
mkdir -p "$DB/installed" "$DL"
[ -f "$DB/installed.db" ] || : > "$DB/installed.db"

# 系统组件保护名单（卸载会导致环境瘫痪）
PROTECTED=" bash bzip2 coreutils curl dash dpkg gawk grep gzip ncurses readline sed tar libbz2 libcurl liblzma openssl ca-certificates zlib termux-tools "

# ---------- 索引 ----------

cmd_update() {
  echo "→ 更新软件索引: $MIRROR"
  local base="$MIRROR/dists/stable/main/binary-$ARCH"
  local ok=0
  rm -f "$IDX.new" "$IDX.xz"
  # 优先 Packages.xz（省流量）；Termux 现网多数镜像已只发未压缩 Packages → 404 时回退
  if command -v xz >/dev/null 2>&1; then
    if curl -fSL --connect-timeout 15 --retry 2 -o "$IDX.xz" "$base/Packages.xz" \
       && xz -dc "$IDX.xz" > "$IDX.new" 2>/dev/null && [ -s "$IDX.new" ]; then ok=1; fi
    rm -f "$IDX.xz"
  fi
  if [ "$ok" != "1" ]; then
    rm -f "$IDX.new"
    if curl -fSL --connect-timeout 15 --retry 2 -o "$IDX.new" "$base/Packages" \
       && [ -s "$IDX.new" ]; then ok=1; fi
  fi
  if [ "$ok" = "1" ]; then
    mv "$IDX.new" "$IDX"
    echo "✓ 索引已更新，共 $(grep -c '^Package: ' "$IDX") 个包"
  else
    rm -f "$IDX.new"
    echo "✗ 索引下载失败：请检查网络，或更换镜像（$MIRROR_FILE）"
    exit 1
  fi
}

# 输出指定包名的完整索引段落（awk 段落模式，命中即退出）
find_stanza() {
  awk -v p="$1" 'BEGIN{RS="";FS="\n"}
    { for(i=1;i<=NF;i++) if($i=="Package: "p){print $0; exit} }' "$IDX"
}

# 从 stdin 段落中提取单值字段，如: get_field Version
get_field() {
  awk -v f="$1: " '{ if(index($0,f)==1){ print substr($0,length(f)+1); exit } }'
}

is_installed() { grep -q "^$1 " "$DB/installed.db" 2>/dev/null; }

in_reinstall_list() {
  [ "${REINSTALL:-}" = "1" ] || return 1
  case " ${REINSTALL_PKGS:-} " in *" $1 "*) return 0 ;; esac
  return 1
}

# 已装且不在重装名单里 → 跳过
skip_pkg() { is_installed "$1" && ! in_reinstall_list "$1"; }

# ---------- 依赖递归解析 ----------

declare -A VISITED
declare -A DEPS_OF
ORDER=()
RESOLVE_ERR=""

resolve() {
  local p="$1"
  [ -n "${VISITED[$p]:-}" ] && return 0
  VISITED[$p]=1
  skip_pkg "$p" && return 0
  local stanza; stanza="$(find_stanza "$p")"
  if [ -z "$stanza" ]; then RESOLVE_ERR="$RESOLVE_ERR $p"; return 1; fi
  local deps pre depnorm="" d
  pre="$(printf '%s\n' "$stanza" | get_field Pre-Depends)"
  deps="$(printf '%s\n' "$stanza" | get_field Depends)"
  deps="${pre:+$pre, }$deps"
  local IFS=','
  for d in $deps; do
    d="${d%%|*}"          # 备选依赖取第一个
    d="${d%%(*}"          # 去版本约束
    d="$(printf '%s' "$d" | tr -d ' \t')"
    [ -n "$d" ] || continue
    depnorm="${depnorm:+$depnorm,}$d"
    resolve "$d" || true  # 错误累积到 RESOLVE_ERR，统一在顶层报告
  done
  DEPS_OF[$p]="${depnorm:--}"
  ORDER+=("$p")
}

# ---------- 解包 ----------

run_postinst() {
  local ctl="$DB/.ctl"
  rm -rf "$ctl"; mkdir -p "$ctl"
  if dpkg-deb -e "$1" "$ctl" 2>/dev/null && [ -f "$ctl/postinst" ]; then
    PREFIX="$PREFIX" bash "$ctl/postinst" configure >/dev/null 2>&1 \
      || echo "  ⚠ $2 的 postinst 有告警（一般可忽略）"
  fi
  rm -rf "$ctl"
}

# 把解包临时目录并入 $PREFIX。
# Termux deb 内为绝对布局（./data/data/com.termux/files/usr/...）：
# 必须取 usr 子树并入，否则文件全嵌套到 $PREFIX/data/...（b5-b12 的致命 bug）；
# 兼容前缀相对布局（./bin/...，直接并入）。
merge_prefix_tree() {
  local tmpd="$1" sub="$1/data/data/com.termux/files/usr"
  if [ -d "$sub" ]; then
    cp -a "$sub/." "$PREFIX/" || return 1
  else
    cp -a "$tmpd/." "$PREFIX/" || return 1
  fi
}

# 用解包临时目录生成 $PREFIX 相对文件清单（目录带 / 后缀，供 remove 使用）
record_from_tmp() {
  local tmpd="$1" sub="$1/data/data/com.termux/files/usr"
  [ -d "$sub" ] || sub="$tmpd"
  ( cd "$sub" && find . -mindepth 1 \( -type d -printf '%p/\n' -o -printf '%p\n' \) | sed 's|^\./||' )
}

# 兜底：手工解析 ar 成员 + tar 管道解包（dpkg-deb 不可用时；
# 注意 tar 无法处理 zst（无 zstd CLI 时），仅作最后手段）
extract_manual() {
  local FILE="$1" PKG="$2" offset total header name size data_start next
  local tmpd="$DB/.extract-m"
  rm -rf "$tmpd"; mkdir -p "$tmpd"
  offset=8; total=$(wc -c < "$FILE")
  while [ "$offset" -lt "$total" ]; do
    header=$(dd if="$FILE" bs=1 skip=$offset count=60 2>/dev/null)
    name=$(printf '%s' "$header" | cut -c1-16 | tr -d ' /')
    size=$(printf '%s' "$header" | cut -c49-58 | tr -d ' ')
    size=$((size + 0)); data_start=$((offset + 60))
    case "$name" in
      data.tar.xz|data.tar.gz|data.tar.zst|data.tar)
        if dd if="$FILE" bs=1M iflag=skip_bytes,count_bytes skip=$data_start count=$size 2>/dev/null \
           | tar -xf - -C "$tmpd"; then
          merge_prefix_tree "$tmpd" && record_from_tmp "$tmpd" > "$DB/installed/$PKG.list"
          local rc=$?
          rm -rf "$tmpd"; return $rc
        else
          rm -rf "$tmpd"; return 1
        fi ;;
    esac
    next=$((data_start + size)); [ $((size % 2)) -eq 1 ] && next=$((next + 1))
    offset=$next
  done
  echo "✗ 未找到 data 成员: $FILE"; rm -rf "$tmpd"; return 1
}

extract_deb() {
  local deb="$1" p="$2"
  if command -v dpkg-deb >/dev/null 2>&1; then
    local tmpd="$DB/.extract"
    rm -rf "$tmpd"; mkdir -p "$tmpd"
    if dpkg-deb -x "$deb" "$tmpd" 2>/dev/null; then
      if merge_prefix_tree "$tmpd"; then
        record_from_tmp "$tmpd" > "$DB/installed/$p.list"
        rm -rf "$tmpd"
        run_postinst "$deb" "$p"
        return 0
      fi
      rm -rf "$tmpd"
      echo "✗ 并入 $PREFIX 失败: $p"
      return 1
    fi
    rm -rf "$tmpd"
    echo "  ⚠ dpkg-deb 解包失败，尝试手工解包…"
  fi
  extract_manual "$deb" "$p"
}

# ---------- 已装记录 ----------

db_put() { # pkg ver deps
  grep -v "^$1 " "$DB/installed.db" > "$DB/.db.tmp" 2>/dev/null || true
  [ -f "$DB/.db.tmp" ] && mv "$DB/.db.tmp" "$DB/installed.db"
  echo "$1 $2 ${3:--}" >> "$DB/installed.db"
}

db_del() {
  grep -v "^$1 " "$DB/installed.db" > "$DB/.db.tmp" 2>/dev/null || true
  [ -f "$DB/.db.tmp" ] && mv "$DB/.db.tmp" "$DB/installed.db"
}

# ---------- 子命令 ----------

install_local_deb() {
  local deb="$1" p ver
  p="$(dpkg-deb -f "$deb" Package 2>/dev/null)"; p="${p:-$(basename "$deb" .deb)}"
  ver="$(dpkg-deb -f "$deb" Version 2>/dev/null)"; ver="${ver:-local}"
  echo "  ⇢ 解包 $(basename "$deb")"
  extract_deb "$deb" "$p" || { echo "✗ 解包失败: $deb"; return 1; }
  db_put "$p" "$ver" "-"
  echo "  ✓ $p $ver（本地安装）"
}

cmd_install() {
  [ $# -ge 1 ] || { echo "用法: vci-pkg install <包名|xxx.deb> [更多...]"; exit 1; }
  local locals=() names=() a p
  for a in "$@"; do
    case "$a" in
      *.deb) [ -f "$a" ] && locals+=("$a") || { echo "✗ 文件不存在: $a"; exit 1; } ;;
      *) names+=("$a") ;;
    esac
  done

  for a in "${locals[@]}"; do install_local_deb "$a" || exit 1; done
  [ ${#names[@]} -eq 0 ] && return 0

  [ -s "$IDX" ] || { echo "✗ 软件索引缺失，请先运行: vci-pkg update"; exit 1; }
  [ "${REINSTALL:-}" = "1" ] && REINSTALL_PKGS=" ${names[*]} "

  for p in "${names[@]}"; do resolve "$p" || true; done
  if [ -n "$RESOLVE_ERR" ]; then
    echo "✗ 未在索引中找到:$RESOLVE_ERR"
    echo "  可先 vci-pkg update 更新索引，或 vci-pkg search <关键词> 查正确包名"
    exit 1
  fi

  local todo=()
  for p in "${ORDER[@]}"; do skip_pkg "$p" || todo+=("$p"); done
  [ ${#todo[@]} -eq 0 ] && { echo "✓ 已是最新，无需安装"; return 0; }
  echo "→ 共 ${#todo[@]} 个包待装: ${todo[*]}"

  for p in "${todo[@]}"; do
    local stanza ver fn sha deb
    stanza="$(find_stanza "$p")"
    ver="$(printf '%s\n' "$stanza" | get_field Version)"
    fn="$(printf '%s\n' "$stanza" | get_field Filename)"
    sha="$(printf '%s\n' "$stanza" | get_field SHA256)"
    [ -n "$fn" ] || { echo "✗ $p 索引缺少 Filename 字段"; exit 1; }
    deb="$DL/$(basename "$fn")"
    if [ ! -s "$deb" ]; then
      echo "  ↓ 下载 $p $ver"
      curl -fSL --connect-timeout 15 --retry 2 -o "$deb.tmp" "$MIRROR/$fn" \
        || { echo "✗ 下载失败: $p（$MIRROR/$fn）"; rm -f "$deb.tmp"; exit 1; }
      mv "$deb.tmp" "$deb"
    fi
    if [ -n "$sha" ] && command -v sha256sum >/dev/null 2>&1; then
      echo "$sha  $deb" | sha256sum -c --quiet - 2>/dev/null \
        || { echo "✗ 校验失败: $p（已删除损坏文件，请重试）"; rm -f "$deb"; exit 1; }
    fi
    echo "  ⇢ 安装 $p $ver"
    extract_deb "$deb" "$p" || { echo "✗ 解包失败: $p"; exit 1; }
    db_put "$p" "$ver" "${DEPS_OF[$p]:--}"
    echo "  ✓ $p $ver"
  done
  echo "✓ 安装完成（${#todo[@]} 个包）"
}

cmd_remove() {
  [ $# -ge 1 ] || { echo "用法: vci-pkg remove <包名> [更多...]"; exit 1; }
  local p dependents
  for p in "$@"; do
    is_installed "$p" || { echo "· $p 未安装，跳过"; continue; }
    case "$PROTECTED" in *" $p "*) echo "✗ $p 是系统组件，禁止卸载"; continue ;; esac
    dependents=$(awk -v p="$p" '$1!=p && $3!="-" && $3!="" {n=split($3,a,",");for(i=1;i<=n;i++)if(a[i]==p){print $1;break}}' "$DB/installed.db")
    if [ -n "$dependents" ]; then
      echo "✗ $p 被以下包依赖，无法卸载: $(echo $dependents)"
      continue
    fi
    echo "  ⇢ 卸载 $p"
    if [ -s "$DB/installed/$p.list" ]; then
      grep -v '/$' "$DB/installed/$p.list" | while read -r f; do rm -f "$PREFIX/$f" 2>/dev/null; done
      grep '/$' "$DB/installed/$p.list" | sort -r | while read -r f; do rmdir "$PREFIX/$f" 2>/dev/null; done
    fi
    rm -f "$DB/installed/$p.list"
    db_del "$p"
    echo "  ✓ $p 已卸载"
  done
}

cmd_upgrade() {
  [ -s "$IDX" ] || cmd_update
  [ -s "$DB/installed.db" ] || { echo "（暂无已装包记录）"; return 0; }
  local p ver _rest stanza idxver
  local up=()
  while read -r p ver _rest; do
    [ -n "$p" ] || continue
    stanza="$(find_stanza "$p")"
    idxver="$(printf '%s\n' "$stanza" | get_field Version)"
    [ -n "$idxver" ] && [ "$idxver" != "$ver" ] && up+=("$p")
  done < "$DB/installed.db"
  [ ${#up[@]} -eq 0 ] && { echo "✓ 全部已是最新"; return 0; }
  echo "→ 发现 ${#up[@]} 个可升级: ${up[*]}"
  REINSTALL=1 cmd_install "${up[@]}"
}

cmd_list() {
  if [ -s "$DB/installed.db" ]; then
    sort "$DB/installed.db" | awk '{printf "%-28s %s\n",$1,$2}'
  else
    echo "（暂无 vci-pkg 安装的包；系统自带组件不在此列）"
  fi
}

cmd_search() {
  [ -s "$IDX" ] || { echo "✗ 索引缺失，请先 vci-pkg update"; exit 1; }
  [ $# -ge 1 ] || { echo "用法: vci-pkg search <关键词>"; exit 1; }
  awk -v q="$1" 'BEGIN{RS="";FS="\n";q=tolower(q)}
    { name=""; desc="";
      for(i=1;i<=NF;i++){
        if(index($i,"Package: ")==1) name=substr($i,10);
        else if(index($i,"Description: ")==1) desc=substr($i,14);
      }
      if(name!="" && index(tolower(name" "desc),q)) printf "%-28s %s\n", name, desc;
    }' "$IDX" | head -50
}

cmd_info() {
  [ -s "$IDX" ] || { echo "✗ 索引缺失，请先 vci-pkg update"; exit 1; }
  [ $# -ge 1 ] || { echo "用法: vci-pkg info <包名>"; exit 1; }
  local s v f
  s="$(find_stanza "$1")"
  [ -n "$s" ] || { echo "✗ 未找到: $1"; exit 1; }
  for f in Package Version Depends Filename Size SHA256 Description; do
    v="$(printf '%s\n' "$s" | get_field "$f")"
    [ -n "$v" ] && printf '%-12s %s\n' "$f:" "$v"
  done
  if is_installed "$1"; then echo "状态:         已安装"; else echo "状态:         未安装"; fi
}

usage() {
  cat <<'EOF'
vci-pkg —— VCI 内置包管理器（apt 替代，自动依赖解析）
用法:
  vci-pkg update              更新软件索引（首次使用或提示索引缺失时执行）
  vci-pkg install <包...>     安装（自动解析依赖、国内镜像下载、解包）
  vci-pkg install <xx.deb>    安装本地 .deb 文件
  vci-pkg reinstall <包...>   强制重装
  vci-pkg remove <包...>      卸载（有反向依赖或系统组件会拒绝）
  vci-pkg upgrade             升级全部已装包到索引版本
  vci-pkg search <关键词>     搜索（名称+描述）
  vci-pkg info <包名>         查看包详情
  vci-pkg list                列出已装包
镜像: 修改 etc/vci-pkg-mirror（默认清华源）
EOF
}

case "${1:-}" in
  update)            shift; cmd_update "$@" ;;
  install|add)       shift; cmd_install "$@" ;;
  reinstall)         shift; REINSTALL=1; cmd_install "$@" ;;
  remove|uninstall)  shift; cmd_remove "$@" ;;
  upgrade)           shift; cmd_upgrade "$@" ;;
  list|list-installed) cmd_list ;;
  search)            shift; cmd_search "$@" ;;
  info|show)         shift; cmd_info "$@" ;;
  ""|-h|--help|help) usage ;;
  *) echo "✗ 未知命令: $1"; usage; exit 1 ;;
esac
