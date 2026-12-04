/* ============================================================
 * PC 端桥垫片（Windows / macOS / Linux 浏览器 + Electron）
 * 仅在不存在原生 AndroidBridge 时激活：提供同名 API。
 * 同步方法（毫秒级状态/文件调用）走同步 XHR，保持与 Android 版
 * 完全一致的「返回字符串」契约，前端业务代码零改动；
 * 异步长任务（shell/http/安装/文件选择）走 fetch + window 回调，
 * 回调名与 Kotlin callbackJs 相同（__httpDone/__shellDone/__installDone/
 * __dirPicked/__pluginFilePicked/__attachPicked）。
 * ============================================================ */
(function () {
  if (window.AndroidBridge) return; // Android 原生环境，直接退出

  var ORIGIN = location.origin;

  // ---- 同步调用：localhost 毫秒级返回，同步 XHR 保契约（仅用于快调用） ----
  function syncCall(method, args) {
    try {
      var xhr = new XMLHttpRequest();
      xhr.open("POST", ORIGIN + "/bridge/" + method, false); // false = 同步
      xhr.setRequestHeader("Content-Type", "application/json");
      xhr.send(JSON.stringify({ args: args }));
      if (xhr.status === 200) return xhr.responseText;
      return JSON.stringify({ ok: false, error: "桥服务异常 HTTP " + xhr.status });
    } catch (e) {
      return JSON.stringify({ ok: false, error: "桥连接失败: " + (e.message || e) });
    }
  }

  function fireCallback(cbName, reqId, jsonText) {
    var cb = window[cbName];
    if (typeof cb === "function") {
      // Kotlin callbackJs 注入的是 JSON 字面量 → 回调收到的是对象；垫片必须同样给对象
      var data = jsonText;
      try { data = JSON.parse(jsonText); } catch (e) {}
      try { cb(reqId, data); } catch (e) { console.error(cbName, e); }
    }
  }

  // ---- 异步调用：fetch 完成后按 Kotlin 同名回调回灌结果 ----
  function asyncCall(method, cbName, args) {
    var reqId = args[0];
    fetch(ORIGIN + "/bridge/" + method, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ args: args }),
    }).then(function (r) { return r.text(); })
      .then(function (t) { fireCallback(cbName, reqId, t); })
      .catch(function (e) {
        fireCallback(cbName, reqId, JSON.stringify({ ok: false, error: String(e.message || e) }));
      });
  }

  // ---- 文件选择（插件包/附件）：浏览器 <input type=file> + 上传，语义对齐 SAF 版 ----
  function pickAndUpload(reqId, cbName, dest, accept) {
    var input = document.createElement("input");
    input.type = "file";
    if (accept) input.accept = accept;
    input.onchange = function () {
      var f = input.files && input.files[0];
      if (!f) { fireCallback(cbName, reqId, JSON.stringify({ error: "已取消" })); return; }
      fetch(ORIGIN + "/upload", {
        method: "POST",
        headers: {
          "x-vci-name": encodeURIComponent(f.name),
          "x-vci-dest": encodeURIComponent(dest || ""),
          "x-vci-mime": f.type || "",
        },
        body: f,
      }).then(function (r) { return r.text(); })
        .then(function (t) { fireCallback(cbName, reqId, t); })
        .catch(function (e) { fireCallback(cbName, reqId, JSON.stringify({ error: String(e.message || e) })); });
    };
    input.click();
  }

  var shim = {};
  var SYNC = [
    "getWorkspaceRoot", "hasAllFilesAccess", "requestAllFilesAccess", "termuxInstalled",
    "getSdkVersion", "getAppVersion", "openAppSettings", "terminalStatus",
    "hardwarePermStatus", "requestHardwarePerm", "getProotMode", "setProotMode", "pkgManagerStatus",
    "addAllowedRoot", "fsList", "fsRead", "fsWrite", "fsMkdir", "fsDelete", "fsRename",
    "fsReadBase64", "unzip", "openExternal", "focusStart", "focusDone", "focusCancel", "focusDiagnose",
  ];
  SYNC.forEach(function (m) {
    shim[m] = function () { return syncCall(m, Array.prototype.slice.call(arguments)); };
  });

  // ---- 异步长任务 ----
  shim.httpPost = function (reqId, url, headersJson, body, timeoutSec) {
    asyncCall("httpPost", "__httpDone", [reqId, url, headersJson, body, timeoutSec]);
  };
  shim.httpGet = function (reqId, url, headersJson, timeoutSec) {
    asyncCall("httpGet", "__httpDone", [reqId, url, headersJson, timeoutSec]);
  };
  shim.shellRun = function (jobId, workdir, command, timeoutSec) {
    asyncCall("shellRun", "__shellDone", [jobId, workdir, command, timeoutSec]);
  };
  shim.installTerminal = function (reqId) {
    asyncCall("installTerminal", "__installDone", [reqId]);
  };
  shim.pickProjectDir = function (reqId) {
    var p = window.prompt("输入项目目录的绝对路径（PC 端无系统目录选择器，可用服务器上任意目录）：", "");
    if (!p) { fireCallback("__dirPicked", reqId, JSON.stringify({ error: "已取消" })); return; }
    fetch(ORIGIN + "/bridge/registerDir", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ args: [p] }),
    }).then(function (r) { return r.text(); })
      .then(function (t) {
        var d; try { d = JSON.parse(t); } catch (e) { d = null; }
        if (d && d.ok) fireCallback("__dirPicked", reqId, JSON.stringify({ path: d.path }));
        else fireCallback("__dirPicked", reqId, JSON.stringify({ error: (d && d.error) || "路径无效" }));
      })
      .catch(function (e) { fireCallback("__dirPicked", reqId, JSON.stringify({ error: String(e.message || e) })); });
  };
  shim.pickPluginFile = function (reqId) {
    pickAndUpload(reqId, "__pluginFilePicked", "_plugins", ".vcip,.zip,.json");
  };
  shim.pickAttachment = function (reqId, kind, destDir) {
    pickAndUpload(reqId, "__attachPicked", destDir || "", kind === "image" ? "image/*" : "");
  };

  // ---- 原生浏览器面板在 PC 端降级为新标签页 ----
  shim.webOpen = function (url) { try { window.open(url, "_blank"); } catch (e) {} };
  shim.webClose = function () {};
  shim.webDock = function () {};
  shim.webReload = function () {};

  window.AndroidBridge = shim;
  console.log("[pc-shim] PC 桥垫片已激活（" + SYNC.length + " 个同步方法 + 异步/选择器方法）");
})();
