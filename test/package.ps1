param(
  [string]$OutZip = "H:\AGI项目\kimi\xuexitong-helper-V1.0.1-便携免安装版.zip"
)

$ErrorActionPreference = 'Stop'
$srcDir = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
$stageRoot = Join-Path $env:TEMP ("cx-pkg-stage-" + [guid]::NewGuid().ToString('N'))
$stagePkg = Join-Path $stageRoot (Split-Path $srcDir -Leaf)

New-Item -ItemType Directory -Path $stagePkg -Force | Out-Null

# 排除 data（含个人 Key、Cookie、日志）和临时文件，其余全部打入
& robocopy $srcDir $stagePkg /E /XD data .git /XF *.tmp *.part tmp_* /MT:16 /R:1 /W:1 /NFL /NDL /NP | Out-Null
if ($LASTEXITCODE -ge 8) {
  Remove-Item $stageRoot -Recurse -Force -ErrorAction SilentlyContinue
  throw "robocopy 复制失败，退出码 $LASTEXITCODE"
}

$mustExist = @(
  '启动.bat',
  '打开WebUI.bat',
  '使用教程.md',
  'runtime\node.exe',
  'chrome-for-testing\chrome-win64\chrome.exe',
  'node_modules\playwright-core\package.json',
  'src\launcher.js',
  'public\index.html'
)
foreach ($rel in $mustExist) {
  if (-not (Test-Path (Join-Path $stagePkg $rel))) {
    Remove-Item $stageRoot -Recurse -Force -ErrorAction SilentlyContinue
    throw "打包目录缺少必要文件: ${rel}"
  }
}
if (Test-Path (Join-Path $stagePkg 'data')) {
  Remove-Item $stageRoot -Recurse -Force -ErrorAction SilentlyContinue
  throw '打包目录不应包含 data 目录'
}

if (Test-Path $OutZip) { Remove-Item $OutZip -Force }

$sw = [Diagnostics.Stopwatch]::StartNew()
Compress-Archive -Path $stagePkg -DestinationPath $OutZip -CompressionLevel Optimal -Force
$sw.Stop()

Remove-Item $stageRoot -Recurse -Force -ErrorAction SilentlyContinue
$sizeMB = [Math]::Round((Get-Item $OutZip).Length / 1MB, 2)
Write-Host "ZIP 打包完成：$OutZip（$sizeMB MB，耗时 $([Math]::Round($sw.Elapsed.TotalSeconds,1)) 秒）"
