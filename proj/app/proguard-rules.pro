# ---------- JS <-> Kotlin 桥保护（关键！） ----------
# R8 混淆会重命名方法，前端 AndroidBridge.xxx() 按名字调用，混淆后全崩。
# 凡是 @JavascriptInterface 标注的方法一律保留类名与方法名。
-keepclassmembers class * {
    @android.webkit.JavascriptInterface <methods>;
}
# 桥类本体保留（内部匿名 VCIPicker 也命中上面的规则，双保险）
-keep class com.vci.mobileide.JsBridge { *; }

# ---------- WebView 相关 ----------
# WebView 经反射调用的构造器/回调保留
-keepclassmembers class * extends android.webkit.WebViewClient { *; }
-keepclassmembers class * extends android.webkit.WebChromeClient { *; }

# ---------- 第三方库 ----------
# okhttp3 / okio 自带 consumer rules，一般无需额外处理；commons-compress 反射点保底
-keep class org.apache.commons.compress.** { *; }
-dontwarn org.apache.commons.compress.**

# 去掉 R8 对 okhttp 平台版本的唠叨
-dontwarn okhttp3.**
-dontwarn okio.**
