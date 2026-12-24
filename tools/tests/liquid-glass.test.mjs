import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const WWW = path.join(ROOT, "proj/app/src/main/assets/www");

const glassCss = fs.readFileSync(path.join(WWW, "glass.css"), "utf8");
const glassJs = fs.readFileSync(path.join(WWW, "glass.js"), "utf8");
const skinJs = fs.readFileSync(path.join(WWW, "vcix-skin.js"), "utf8");
const skinsCss = fs.readFileSync(path.join(WWW, "vcix-skins.css"), "utf8");
const sceneJs = fs.readFileSync(path.join(WWW, "vcix-glass-scene.js"), "utf8");

test("glass.css：按钮光效遵循同选择器闭合包含块与局部像素定半径光斑", () => {
  assert.match(
    glassCss,
    /\.lg-root \[data-glass\]:is\(button,\[data-spring\]\)\{\s*position:relative;overflow:hidden;isolation:isolate/,
    "按钮/弹性控件必须同选择器闭合 position:relative + overflow:hidden + isolation:isolate"
  );
  assert.match(
    glassCss,
    /radial-gradient\(var\(--lg-spot-r,\s*72px\)\s+circle\s+at\s+var\(--lg-px,50%\)\s+var\(--lg-py,30%\)/,
    "光斑必须基于局部像素坐标 --lg-px/--lg-py 与固定像素半径"
  );
  assert.match(
    glassCss,
    /@media\(hover:hover\)\{[\s\S]*?:hover::after/,
    ":hover 光斑必须限定在 @media(hover:hover) 内，防止安卓触屏抬手残留死光斑"
  );
});

test("glass.js：输出局部像素坐标 --lg-px/--lg-py 并暴露 refresh 支持动态注入按钮", () => {
  assert.match(glassJs, /setProperty\('--lg-px'/, "必须写入 --lg-px");
  assert.match(glassJs, /setProperty\('--lg-py'/, "必须写入 --lg-py");
  assert.match(glassJs, /refresh:bindAll/, "mount 返回对象必须提供 refresh 以绑定运行时后注入的按钮");
});

test("vcix-skin.js：动态补标时刷新绑定，且 setTheme 退出玻璃必须调 stopGlass()", () => {
  assert.match(skinJs, /lgUI\.refresh\(\)/, "tagGlassDom 应调用 lgUI.refresh() 补绑后注入按钮（如 #btnAccount）");
  const m = skinJs.match(/function patchSetTheme\(\)[\s\S]*?return true;\s*\}/);
  assert.ok(m, "应存在 patchSetTheme");
  assert.match(m[0], /stopGlass\(\)/, "setTheme 切回经典时必须调用 stopGlass() 销毁透镜与极光画布");
});

test("vcix-skins.css & vcix-glass-scene.js：#updateBanner 悬浮圆角、可滚动框免伪元素断层与 resize 解绑", () => {
  assert.match(skinsCss, /:root\[data-skin="liquid"\] #updateBanner\s*\{[\s\S]*?border-radius:\s*14px/, "#updateBanner 必须与 #envBanner 对齐悬浮圆角");
  assert.match(skinsCss, /#appSelectMenu::after[\s\S]*?content:\s*none/, "可滚动玻璃框必须禁用会随首屏截断的 ::before/::after");
  assert.match(sceneJs, /removeEventListener\("resize",\s*resize\)/, "VCIX_SCENE.destroy 必须解绑 resize 监听");
});
