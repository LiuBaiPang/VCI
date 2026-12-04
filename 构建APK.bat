@echo off
chcp 65001 >nul
setlocal enabledelayedexpansion

rem ============================================================
rem  VCI 工作台 —— 一键构建 APK（自包含离线构建，无需联网/无需安装任何软件）
rem  用法：双击本文件 = 构建 release 签名包
rem        构建APK.bat debug = 构建 debug 包
rem ============================================================

rem %~dp0 = 本脚本所在目录（末尾带反斜杠），换机器/换盘符全自动适配
set "ROOT=%~dp0"
if "%ROOT:~-1%"=="\" set "ROOT=%ROOT:~0,-1%"

set "JAVA_HOME=%ROOT%\jdk-17"
set "ANDROID_SDK_ROOT=%ROOT%\.build-env\sdk"
set "ANDROID_HOME=%ANDROID_SDK_ROOT%"
set "GRADLE_USER_HOME=%ROOT%\gradle-home"
set "GRADLE_BAT=%ROOT%\.build-env\gradle\gradle-8.7\bin\gradle.bat"
set "PROJ=%ROOT%\proj"
set "OUTDIR=%ROOT%\APK产出"

rem 构建类型：默认 release
set "VARIANT=%~1"
if "%VARIANT%"=="" set "VARIANT=release"
if /i "%VARIANT%"=="debug" (
  set "TASK=assembleDebug"
  set "APKPATH=%PROJ%\app\build\outputs\apk\debug\app-debug.apk"
) else (
  set "VARIANT=release"
  set "TASK=assembleRelease"
  set "APKPATH=%PROJ%\app\build\outputs\apk\release\app-release.apk"
)

echo ============================================================
echo   构建目录 : %ROOT%
echo   构建类型 : %VARIANT%
echo ============================================================
echo.

rem ---------- 环境自检 ----------
if not exist "%JAVA_HOME%\bin\java.exe"      ( echo [错误] 缺少 JDK：%JAVA_HOME% & goto :fail )
if not exist "%GRADLE_BAT%"                  ( echo [错误] 缺少 Gradle：%GRADLE_BAT% & goto :fail )
if not exist "%ANDROID_SDK_ROOT%\platforms\android-34" ( echo [错误] 缺少 Android SDK：%ANDROID_SDK_ROOT% & goto :fail )
if not exist "%PROJ%\settings.gradle"        ( echo [错误] 缺少工程源码：%PROJ% & goto :fail )

rem ---------- 生成 local.properties（绝不能硬编码，必须每次按当前路径重写） ----------
rem Gradle 的 sdk.dir 要求正斜杠或双反斜杠，这里统一转成正斜杠最省事
set "SDK_FWD=%ANDROID_SDK_ROOT:\=/%"
> "%PROJ%\local.properties" echo # 本文件由 构建APK.bat 自动生成，请勿手工修改
>>"%PROJ%\local.properties" echo sdk.dir=%SDK_FWD%
echo [1/3] 已生成 local.properties  ^-^>  %SDK_FWD%

rem ---------- 前端资源混淆（可选步骤：有 Node 才做） ----------
rem release/assets/www 已随包提供，没装 Node 也能正常出包
where node >nul 2>nul
if %errorlevel%==0 (
  if exist "%ROOT%\tools\obfuscate-www.js" (
    echo [2/3] 检测到 Node.js，重新生成混淆前端资源...
    pushd "%ROOT%"
    node "tools\obfuscate-www.js"
    if errorlevel 1 echo       [提示] 混淆脚本执行失败，将使用随包自带的 release 资源继续构建
    popd
  ) else (
    echo [2/3] 跳过前端混淆（未找到 tools\obfuscate-www.js）
  )
) else (
  echo [2/3] 未安装 Node.js，直接使用随包自带的混淆资源（不影响出包）
)

rem ---------- Gradle 离线构建 ----------
echo [3/3] 开始 Gradle 构建（离线模式，首次约需数分钟）...
echo.
pushd "%PROJ%"
call "%GRADLE_BAT%" %TASK% --offline --console=plain
set "GRADLE_EXIT=%errorlevel%"
popd

if not "%GRADLE_EXIT%"=="0" (
  echo.
  echo [错误] Gradle 构建失败，退出码 %GRADLE_EXIT%
  goto :fail
)

if not exist "%APKPATH%" (
  echo.
  echo [错误] 构建流程结束但未找到 APK：%APKPATH%
  goto :fail
)

rem ---------- 复制产物 ----------
if not exist "%OUTDIR%" mkdir "%OUTDIR%"
for /f %%t in ('powershell -NoProfile -Command "Get-Date -Format yyyyMMdd-HHmm"') do set "STAMP=%%t"
set "FINAL=%OUTDIR%\VCI工作台-%VARIANT%-%STAMP%.apk"
copy /y "%APKPATH%" "%FINAL%" >nul

echo.
echo ============================================================
echo   构建成功
echo   产物: %FINAL%
for %%F in ("%FINAL%") do echo   大小: %%~zF 字节
echo ============================================================
echo.
pause
exit /b 0

:fail
echo.
echo 构建未完成，请把上面的报错信息发给开发者。
echo.
pause
exit /b 1
