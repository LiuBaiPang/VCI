#!__PREFIX__/bin/bash
# pkg —— Termux 兼容入口（已替换原 pkg 脚本）：全部转发到 vci-pkg。
# 背景：本机 apt/dpkg 二进制硬编码 Termux 私有路径（/data/data/com.termux/...），
# 无论是否安装 Termux 都无法读取其配置 → 包管理瘫痪。
# vci-pkg 提供同等能力：依赖解析 / 镜像下载 / 解包安装 / 卸载 / 升级。
case "${1:-}" in
  install|in)          shift; exec vci-pkg install "$@" ;;
  reinstall)           shift; exec vci-pkg reinstall "$@" ;;
  remove|uninstall|rm) shift; exec vci-pkg remove "$@" ;;
  update)              exec vci-pkg update ;;
  upgrade)             exec vci-pkg upgrade ;;
  search)              shift; exec vci-pkg search "$@" ;;
  show|info)           shift; exec vci-pkg info "$@" ;;
  list-installed|list) exec vci-pkg list ;;
  files)               shift; cat "__PREFIX__/var/vci-pkg/installed/${1:-}.list" 2>/dev/null || echo "未安装或无记录: ${1:-}" ;;
  *)                   exec vci-pkg "$@" ;;
esac
