#requires -Version 5.1
<#
.SYNOPSIS
    按依赖顺序启动 NSSM 托管的 HDR 服务，并等待端口与健康检查。
.DESCRIPTION
    需要管理员权限。只处理 HDRMySQL / HDRRedis / HDRModel / HDRBackend /
    HDRWorker / HDRNginx；HDRFrontend 是 Vite 开发服务，不启动（若在运行会停掉）。
    服务必须已经用 scripts\install-services.ps1 安装过；本脚本不安装服务。
.EXAMPLE
    powershell -ExecutionPolicy Bypass -File scripts\start-hdr-services.ps1
.EXAMPLE
    powershell -ExecutionPolicy Bypass -File scripts\start-hdr-services.ps1 -CheckOnly
.EXAMPLE
    powershell -ExecutionPolicy Bypass -File scripts\start-hdr-services.ps1 -SkipWorker
#>
[CmdletBinding()]
param(
    [switch]$CheckOnly,
    [switch]$SkipWorker,
    [int]$TimeoutSeconds = 180
)

$ErrorActionPreference = 'Stop'
$runtime = if ($env:HDR_RUNTIME) { $env:HDR_RUNTIME } else { 'D:\HDR-runtime' }
$services = @('HDRMySQL', 'HDRRedis', 'HDRModel', 'HDRBackend')
if (-not $SkipWorker) { $services += 'HDRWorker' }
$services += 'HDRNginx'
$portOf = @{
    HDRMySQL = 13316
    HDRRedis = 16379
    HDRModel = 5001
    HDRBackend = 8080
    HDRNginx = 443
}

function Write-Status([string]$tag, [string]$message, [string]$color = 'Gray') {
    Write-Host ("[{0}] {1}" -f $tag, $message) -ForegroundColor $color
}

function Test-Admin {
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    $principal = New-Object Security.Principal.WindowsPrincipal($identity)
    return $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

function Wait-Tcp([int]$Port, [int]$Seconds) {
    $deadline = (Get-Date).AddSeconds($Seconds)
    while ((Get-Date) -lt $deadline) {
        if (Get-NetTCPConnection -State Listen -LocalPort $Port -ErrorAction SilentlyContinue) { return $true }
        Start-Sleep -Seconds 2
    }
    return $false
}

function Wait-Health([string]$Url, [int]$Seconds) {
    if (-not (Get-Command curl.exe -ErrorAction SilentlyContinue)) {
        throw '找不到 curl.exe，无法做 HTTP 健康检查'
    }
    $deadline = (Get-Date).AddSeconds($Seconds)
    while ((Get-Date) -lt $deadline) {
        $body = @(& curl.exe -sk --max-time 5 $Url 2>$null)
        if ($LASTEXITCODE -eq 0 -and (($body -join "`n") -match '"status"\s*:\s*"UP"')) { return $true }
        Start-Sleep -Seconds 2
    }
    return $false
}

$frontend = Get-Service -Name 'HDRFrontend' -ErrorAction SilentlyContinue
if (-not $CheckOnly -and $frontend -and $frontend.Status -eq 'Running') {
    Stop-Service -Name 'HDRFrontend' -Force
    Write-Status 'WARN' 'HDRFrontend 是 Vite 开发服务，已停止；生产入口走 HDRNginx 443。' 'Yellow'
}

$missing = @()
foreach ($name in $services) {
    if (-not (Get-Service -Name $name -ErrorAction SilentlyContinue)) { $missing += $name }
}
if ($missing.Count -gt 0) {
    Write-Status 'FAIL' "未安装服务：$($missing -join ', ')" 'Red'
    Write-Host '  先以管理员运行：powershell -ExecutionPolicy Bypass -File scripts\install-services.ps1'
    exit 2
}

if ($CheckOnly) {
    Write-Status 'INFO' '只检查，不启动。' 'Cyan'
    Get-Service -Name ($services + 'HDRFrontend') -ErrorAction SilentlyContinue |
        Format-Table Name, Status, StartType -AutoSize
    exit 0
}

if (-not (Test-Admin)) {
    Write-Status 'FAIL' '需要管理员权限：请右键 PowerShell → 以管理员身份运行。' 'Red'
    exit 1
}

Write-Status 'INFO' "启动顺序：$($services -join ' → ')" 'Cyan'

foreach ($name in $services) {
    $service = Get-Service -Name $name -ErrorAction Stop
    if ($service.Status -ne 'Running') {
        Write-Host "  启动 $name ..."
        Start-Service -Name $name
    } else {
        Write-Host "  $name 已在运行"
    }

    if ($portOf.ContainsKey($name)) {
        $port = [int]$portOf[$name]
        if (-not (Wait-Tcp -Port $port -Seconds $TimeoutSeconds)) {
            Write-Status 'FAIL' "$name 的端口 $port 在 $TimeoutSeconds 秒内未就绪" 'Red'
            $log = Join-Path $runtime ("logs\svc-$name.err.log")
            if (Test-Path -LiteralPath $log) { Write-Host "  日志：$log" }
            exit 1
        }
        Write-Status 'PASS' "$name :$port 已监听" 'Green'
    }
}

$httpChecks = @(
    @{ Name = '模型服务'; Url = 'http://127.0.0.1:5001/api/v1/health'; Log = (Join-Path $runtime 'logs\svc-HDRModel.err.log') },
    @{ Name = '后端';     Url = 'http://127.0.0.1:8080/api/health';     Log = (Join-Path $runtime 'logs\svc-HDRBackend.err.log') },
    @{ Name = 'Nginx';    Url = 'https://127.0.0.1/api/health';         Log = 'D:\HDR-tools\nginx\nginx-1.27.5\logs\error.log' }
)
foreach ($check in $httpChecks) {
    if (-not (Wait-Health -Url $check.Url -Seconds $TimeoutSeconds)) {
        Write-Status 'FAIL' "$($check.Name) 健康检查失败：$($check.Url)" 'Red'
        if (Test-Path -LiteralPath $check.Log) { Write-Host "  日志：$($check.Log)" }
        exit 1
    }
    Write-Status 'PASS' "$($check.Name) 健康检查通过：$($check.Url)" 'Green'
}

$listeners443 = @(Get-NetTCPConnection -State Listen -LocalPort 443 -ErrorAction SilentlyContinue |
    Where-Object { $_.LocalAddress -notin @('127.0.0.1', '::1') })
if ($listeners443.Count -eq 0) {
    Write-Status 'FAIL' '443 只监听回环地址，手机热点无法访问；检查 HDRNginx 的 listen 配置。' 'Red'
    exit 1
}

$exposed = @(Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue | Where-Object {
    $_.LocalPort -in @(8080, 5001, 13316, 16379) -and $_.LocalAddress -notin @('127.0.0.1', '::1')
})
if ($exposed.Count -gt 0) {
    $detail = (@($exposed | ForEach-Object { "$($_.LocalAddress):$($_.LocalPort)" })) -join ', '
    Write-Status 'FAIL' "内部端口对非回环地址监听：$detail" 'Red'
    exit 1
}
Write-Status 'PASS' '8080/5001/13316/16379 均只监听回环' 'Green'

if (-not $SkipWorker) {
    $redisCli = Join-Path $runtime 'redis\redis-cli.exe'
    if (Test-Path -LiteralPath $redisCli) {
        $deadline = (Get-Date).AddSeconds(30)
        $heartbeat = '0'
        while ((Get-Date) -lt $deadline) {
            $heartbeat = ([string](& $redisCli -h 127.0.0.1 -p 16379 exists training:worker:heartbeat 2>$null)).Trim()
            if ($heartbeat -eq '1') { break }
            Start-Sleep -Seconds 2
        }
        if ($heartbeat -eq '1') {
            Write-Status 'PASS' '训练 worker 已上报 heartbeat' 'Green'
        } else {
            Write-Status 'WARN' '训练 worker 未在 30 秒内上报 heartbeat；只做识别可暂时忽略。' 'Yellow'
        }
    } else {
        Write-Status 'WARN' "找不到 $redisCli，跳过 worker 心跳检查。"
    }
}

Write-Status 'PASS' 'HDR 服务已启动并通过健康检查。' 'Green'
Get-Service -Name ($services + 'HDRFrontend') -ErrorAction SilentlyContinue |
    Format-Table Name, Status, StartType -AutoSize
exit 0
