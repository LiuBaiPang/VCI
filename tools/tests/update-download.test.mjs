/**
 * 应用内更新的下载地址与资产挑选（0.44.0）。
 *
 * 要守住的不变量：
 *   1. 镜像必须是**追加前缀**，不能改动原 URL 的路径部分——改了就下不到
 *   2. 优先挑 assets 里的真 APK；拿不到 assets 时按 GitHub 固定命名规则兜底，
 *      但**连 tag 都没有就返回 null**（不能凭空拼一个会 404 的地址冒充成功）
 *   3. 版本号里的 `v` 前缀要去掉，否则文件名会变成 `VCI-Workbench-vv0.44.0-...`
 */
import test from "node:test";
import assert from "node:assert/strict";
import { extractAssignment, extractFunction, loadSource } from "./load-app-fns.mjs";

const src = loadSource();

// 模块级常量：被测函数是自由变量引用它，必须先于 eval 初始化
const UPDATE_CHECK = eval(
  `(${extractAssignment(src, "UPDATE_CHECK").replace(/^(?:const|let|var)\s+UPDATE_CHECK\s*=\s*/, "").replace(/;\s*$/, "")})`
);
const updateDlCandidates = eval(`(${extractFunction(src, "updateDlCandidates")})`);
// pickUpdateAsset 内部用 parseVersionTag 判「这是不是一个版本号」，不注入会 ReferenceError
const parseVersionTag = eval(`(${extractFunction(src, "parseVersionTag")})`);
const pickUpdateAsset = eval(`(${extractFunction(src, "pickUpdateAsset")})`);
const fmtBytes = eval(`(${extractFunction(src, "fmtBytes")})`);
// 横幅绘制要单独测（hidden 那条回归），它内部会调 downloadLabel / UPDATE_DIR_NAME。
// 常量用正则取：eval 一个 const 不会泄漏到模块作用域，函数体里会 ReferenceError。
const UPDATE_DIR_NAME = (src.match(/const UPDATE_DIR_NAME\s*=\s*"([^"]+)"/) || [])[1];
assert.ok(UPDATE_DIR_NAME, "源码里没找到 UPDATE_DIR_NAME");
const downloadLabel = eval(`(${extractFunction(src, "downloadLabel")})`);
const paintUpdateBanner = eval(`(${extractFunction(src, "paintUpdateBanner")})`);
// 0.45.1：更新包必须落在固定的工作区根，不能跟着当前打开的项目跑
const updateDir = eval(`(${extractFunction(src, "updateDir")})`);

const REL = {
  tag_name: "v0.44.0",
  name: "VCI 工作台 v0.44.0 · 应用内更新",
  html_url: "https://github.com/LiuBaiPang/VCI/releases/tag/v0.44.0",
  assets: [{
    name: "VCI-Workbench-v0.44.0-release.apk",
    browser_download_url: "https://github.com/LiuBaiPang/VCI/releases/download/v0.44.0/VCI-Workbench-v0.44.0-release.apk",
    size: 33179999,
  }],
};

test("updateDlCandidates：直连在前，镜像只追加前缀、不动原路径", () => {
  const url = "https://github.com/LiuBaiPang/VCI/releases/download/v0.44.0/x.apk";
  const out = updateDlCandidates(url);
  assert.equal(out[0], url, "直连必须排第一");
  assert.equal(out.length, 1 + UPDATE_CHECK.mirrors.length);
  for (let i = 1; i < out.length; i++) {
    assert.ok(out[i].endsWith(url), "镜像必须是 前缀+原URL，不能改路径：" + out[i]);
    assert.ok(out[i].startsWith("https://"), out[i]);
  }
  assert.deepEqual(out.slice(1), UPDATE_CHECK.mirrors.map(m => m + url));
});

test("updateDlCandidates：空地址返回空数组（不拼出 undefined）", () => {
  assert.deepEqual(updateDlCandidates(""), []);
  assert.deepEqual(updateDlCandidates(null), []);
  assert.deepEqual(updateDlCandidates(undefined), []);
});

test("pickUpdateAsset：优先用 assets 里的 APK（名字/地址/体积全取）", () => {
  const a = pickUpdateAsset(REL);
  assert.equal(a.name, "VCI-Workbench-v0.44.0-release.apk");
  assert.equal(a.url, REL.assets[0].browser_download_url);
  assert.equal(a.size, 33179999, "体积要带出来——Kotlin 侧拿它做字节数校验");
});

test("pickUpdateAsset：非 APK 资产不会被误挑", () => {
  const rel = {
    tag_name: "v0.44.0",
    assets: [
      { name: "notes.txt", browser_download_url: "https://x/notes.txt", size: 10 },
      { name: "VCI-Workbench-v0.44.0-release.apk", browser_download_url: "https://x/a.apk", size: 99 },
      { name: "sources.zip", browser_download_url: "https://x/s.zip", size: 5 },
    ],
  };
  assert.equal(pickUpdateAsset(rel).name, "VCI-Workbench-v0.44.0-release.apk");
});

test("pickUpdateAsset：没有 assets 时按 GitHub 固定命名兜底，且去掉 v 前缀", () => {
  const a = pickUpdateAsset({ tag_name: "v0.44.0" });
  assert.equal(a.name, "VCI-Workbench-v0.44.0-release.apk", "不能拼出 vv0.44.0");
  assert.ok(a.url.endsWith("/v0.44.0/VCI-Workbench-v0.44.0-release.apk"));
  assert.equal(a.size, 0, "不知道体积就报 0，调用方据此跳过字节校验");
});

test("pickUpdateAsset：连 tag 都没有 → null（不凭空拼会 404 的地址）", () => {
  assert.equal(pickUpdateAsset(null), null);
  assert.equal(pickUpdateAsset({}), null);
  assert.equal(pickUpdateAsset({ tag_name: "" }), null);
  assert.equal(pickUpdateAsset({ tag_name: "VCI-GLASS-2" }), null, "非版本标签不下载");
});

test("pickUpdateAsset：assets 里 URL 缺失时退回兜底地址", () => {
  const a = pickUpdateAsset({ tag_name: "v0.44.0", assets: [{ name: "a.apk", size: 7 }] });
  assert.ok(a.url.includes("/releases/download/v0.44.0/"));
  assert.equal(a.size, 7, "体积还是要取到的");
});

test("fmtBytes：MB / KB / B 三段，不出现 NaN", () => {
  assert.equal(fmtBytes(0), "0 B");
  assert.equal(fmtBytes(512), "512 B");
  assert.equal(fmtBytes(1024), "1 KB");
  assert.equal(fmtBytes(1048576), "1.0 MB");
  assert.equal(fmtBytes(33179999), "31.6 MB");
  assert.equal(fmtBytes("abc"), "0 B");
  assert.equal(fmtBytes(null), "0 B");
});

/**
 * 回归：paintUpdateBanner 必须摘掉 hidden。
 *
 * 0.44.0 开发时真踩过——重写横幅时把 `classList.remove("hidden")` 弄丢了，
 * 结果按钮**在 DOM 里查得到**（单测若只查按钮会全绿）、但用户什么都看不见，
 * 症状和这次要修的「点了没反应」一模一样。真机上是靠 bannerShown 这个断言抓出来的。
 */
test("paintUpdateBanner：画完必须摘掉 hidden，否则按钮在但用户看不见", () => {
  const cls = new Set(["hidden"]);
  const banner = {
    children: [],
    classList: {
      add: c => cls.add(c),
      remove: c => cls.delete(c),
      contains: c => cls.has(c),
    },
    innerHTML: "",
    appendChild(e) { this.children.push(e); },
  };
  const mkEl = () => ({ className: "", textContent: "", onclick: null, style: {}, appendChild() {} });

  const realG = { $: globalThis.$, document: globalThis.document, UpdateDl: globalThis.UpdateDl };
  globalThis.$ = (id) => (id === "updateBanner" ? banner : null);
  globalThis.document = { createElement: mkEl };
  globalThis.UpdateDl = {
    rel: { name: "VCI 工作台 v0.45.0" }, latest: "0.45.0", cur: "0.44.0",
    state: "ready", dest: "", name: "", done: 0, total: 0,
    err: "", cancelled: false, _text: null, _fill: null,
  };
  try {
    assert.equal(cls.has("hidden"), true, "前置：HTML 里默认是 hidden");
    paintUpdateBanner();
    assert.equal(cls.has("hidden"), false, "★ 画完必须摘掉 hidden");
    const labels = banner.children.filter(e => e.textContent).map(e => e.textContent);
    assert.ok(labels.some(t => t.includes("发现新版本")), "文案要画出来：" + labels.join("|"));
    assert.ok(labels.includes("下载更新"), "主按钮必须是「下载更新」");
    assert.ok(labels.includes("忽略此版本"));

    // 三个状态都不该把 hidden 留着
    for (const state of ["downloading", "done", "error"]) {
      cls.add("hidden");
      Object.assign(globalThis.UpdateDl, {
        state, name: "x.apk", err: "boom", done: 10, total: 100, reqId: "r1",
      });
      paintUpdateBanner();
      assert.equal(cls.has("hidden"), false, `state=${state} 也不能是 hidden`);
    }
  } finally {
    globalThis.$ = realG.$;
    globalThis.document = realG.document;
    globalThis.UpdateDl = realG.UpdateDl;
  }
});

/**
 * 回归（0.45.1 实测反馈）：更新包必须落在**固定的工作区根**。
 *
 * 原来写的是 `State.workspace`，而它跟着当前打开的项目变——
 * 用户开着某个子项目点下载，包就被下到了那个项目根目录，
 * 在文件树的工作区根上根本找不到。
 */
test("updateDir：固定落在工作区根，不跟着当前打开的项目跑", () => {
  const real = globalThis.State;
  try {
    globalThis.State = { rootWorkspace: "/sdcard/VCodingProjects", workspace: "/sdcard/VCodingProjects/我的项目" };
    assert.equal(updateDir(), "/sdcard/VCodingProjects/VCI更新", "★ 开着子项目也必须落在工作区根");

    globalThis.State.workspace = "/sdcard/OtherProjects/foo"; // 用户在外面注册的项目根
    assert.equal(updateDir(), "/sdcard/VCodingProjects/VCI更新", "外部项目根也不能改它");

    globalThis.State.workspace = "/sdcard/VCodingProjects";    // 没选项目（就是根）
    assert.equal(updateDir(), "/sdcard/VCodingProjects/VCI更新");

    globalThis.State = { rootWorkspace: "", workspace: "/sdcard/VCodingProjects" };
    assert.equal(updateDir(), "/sdcard/VCodingProjects/VCI更新", "根还没初始化时兜底用 workspace");

    globalThis.State = { rootWorkspace: "", workspace: "" };
    assert.equal(updateDir(), "/VCI更新", "全空也至少不炸、不拼出 undefined");
  } finally {
    globalThis.State = real;
  }
});
