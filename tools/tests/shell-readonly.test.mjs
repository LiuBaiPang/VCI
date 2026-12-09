/**
 * 只读命令判定（P1-⑦）。
 *
 * 这条规则的失败方向必须是**漏放**（多问一次），绝不能是**误放**（悄悄改了东西）。
 * 所以下面每条"应判只读"都配了同形的"应判非只读"反例。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { extractConst, extractFunction, loadSource } from "./load-app-fns.mjs";

const src = loadSource();
// 顶层 const 不挂 window，eval 出来的函数在模块作用域里解析不到 → 先逐个灌进全局
function loadConst(name) {
  const expr = extractConst(src, name)
    .replace(new RegExp(`^const ${name}\\s*=\\s*`), "")
    .replace(/;$/, "");
  return eval(expr);
}
for (const n of ["RO_FIRST_TOKENS", "RO_GIT_SUB", "RO_BLOCK"]) globalThis[n] = loadConst(n);

const isReadOnlyShellCommand = eval(`(${extractFunction(src, "isReadOnlyShellCommand")})`);

const ro = (cmd) => assert.equal(isReadOnlyShellCommand(cmd), true, `应判只读: ${cmd}`);
const rw = (cmd) => assert.equal(isReadOnlyShellCommand(cmd), false, `应判非只读: ${cmd}`);

test("纯查看类命令放行", () => {
  ro("ls -la");
  ro("cat main.py");
  ro("grep -rn 'TODO' src/");
  ro("find . -name '*.kt'");
  ro("git status");
  ro("git log --oneline -10");
  ro("git diff HEAD~1");
  ro("pwd && whoami");
  ro("df -h");
  ro("wc -l app.js");
});

test("带输出重定向的一律不放行（> 就是写文件）", () => {
  rw("ls > out.txt");
  rw("cat a.txt >> b.txt");
  rw("echo hi > /etc/hosts");
  // 2>&1 是 fd 复制，不是写文件，仍应放行
  ro("ls 2>&1");
});

test("破坏性动词一律不放行", () => {
  rw("rm -rf build/");
  rw("sudo rm -rf /tmp/x");
  rw("mv a b");
  rw("chmod 777 x.sh");
  rw("dd if=/dev/zero of=/dev/sda");
  rw("pip install requests");
  rw("apt-get install -y vim");
  rw("npm install lodash");
});

test("管道/串联：每一段都必须只读", () => {
  ro("grep foo a.txt | wc -l");
  ro("cat a.txt | head -20 | tail -5");
  rw("cat a.txt | tee b.txt");        // tee 会写文件
  rw("ls && rm -rf build");           // 后半段危险
  rw("cat a; chmod 777 x");
  rw("find . -name '*.log' | xargs rm"); // xargs 可执行任意命令
});

test("find 的写操作参数不放行", () => {
  rw("find . -name '*.tmp' -delete");
  rw("find . -type f -exec rm {} \\;");
  ro("find . -name '*.ts' -print");
});

test("git 只放读子命令", () => {
  ro("git status --short");
  ro("git blame app.js");
  ro("git remote -v");
  ro("git branch");            // 列出分支 = 读
  ro("git stash list");
  rw("git push origin main");  // 推送
  rw("git commit -m 'x'");
  rw("git checkout .");        // 会改工作区
  rw("git branch -d old");     // 删分支
  rw("git config user.name x");// 写配置（非 --get）
  ro("git config --get user.name");
});

test("sort -o 会写文件 → 不放行；普通 sort 放行", () => {
  ro("sort names.txt");
  rw("sort names.txt -o sorted.txt");
});

test("空/异常输入 fail-closed", () => {
  rw("");
  rw("   ");
  rw(null);
  rw(undefined);
});

test("变量前缀赋值不影响判定", () => {
  ro("FOO=bar ls -la");
  rw("FOO=bar rm -rf x");
});
