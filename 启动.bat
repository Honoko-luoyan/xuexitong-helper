@echo off
chcp 65001 >nul
cd /d "%~dp0"

set "NODE_EXE=%~dp0runtime\node.exe"
if not exist "%NODE_EXE%" (
    where node >nul 2>nul
    if errorlevel 1 (
        echo [错误] 未找到内置运行环境 runtime\node.exe，且系统中未安装 Node.js。
        pause
        exit /b 1
    )
    set "NODE_EXE=node"
)

if not exist "node_modules\playwright-core" (
    echo 未检测到 playwright-core 依赖，正在安装...
    where npm >nul 2>nul
    if errorlevel 1 (
        echo [错误] 缺少 node_modules 依赖，且当前环境无 npm，请使用完整打包版本。
        pause
        exit /b 1
    )
    call npm install --registry=https://registry.npmmirror.com
    if errorlevel 1 (
        echo [错误] 依赖安装失败，请检查网络后重试。
        pause
        exit /b 1
    )
)

echo xuexitong-helper V1.0.3 启动中...
"%NODE_EXE%" "%~dp0src\launcher.js"
if errorlevel 1 pause
