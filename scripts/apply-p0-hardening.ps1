#requires -Version 5.1
<#
.SYNOPSIS
    P0 暴露面收敛：停用 Vite、后端回环、限制 80/443、阻断 8080/5173 远程访问。
.DESCRIPTION
    需要管理员权限。完成后管理员端只走 HDRNginx 443，后端只监听 127.0.0.1。
.EXAMPLE
    powershell -ExecutionPolicy Bypass -File scripts\apply-p0-hardening.ps1
#>
param(
    [string]$LanCidr = '10.63.0.0/16'
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$logDir = 'D:\HDR-runtime\logs'
New-Item -ItemType Directory -Force -Path $logDir | Out-Null
Start-Transcript -Path (Join-Path $logDir 'apply-p0-hardening.log') -Append | Out-Null

$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$principal = New-Object Security.Principal.WindowsPrincipal($identity)
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    Write-Host '需要管理员权限：请右键 PowerShell → 以管理员身份运行。' -ForegroundColor Red
    Stop-Transcript | Out-Null
    exit 1
}

function Wait-Port([int]$port, [int]$seconds = 60) {
    $deadline = (Get-Date).AddSeconds($seconds)
    while ((Get-Date) -lt $deadline) {
        $client = New-Object System.Net.Sockets.TcpClient
        try {
            $client.Connect('127.0.0.1', $port)
            if ($client.Connected) { $client.Close(); return $true }
        } catch { } finally { $client.Dispose() }
        Start-Sleep -Milliseconds 500
    }
    return $false
}

# 1. Vite 开发服务器停用
$frontend = Get-Service -Name 'HDRFrontend' -ErrorAction SilentlyContinue
if ($frontend) {
    if ($frontend.Status -ne 'Stopped') {
        Stop-Service -Name 'HDRFrontend' -Force
        for ($i = 0; $i -lt 30; $i++) {
            Start-Sleep -Milliseconds 500
            $frontend.Refresh()
            if ($frontend.Status -eq 'Stopped') { break }
        }
    }
    Set-Service -Name 'HDRFrontend' -StartupType Disabled
    Write-Host 'HDRFrontend 已停止并禁用（生产管理员端走 443）。' -ForegroundColor Green
} else {
    Write-Host '未找到 HDRFrontend 服务，跳过。' -ForegroundColor Yellow
}

# 2. 80/443 只允许本网段；8080/5173 阻断远程
foreach ($port in @(80, 443)) {
    $rule = Get-NetFirewallRule -DisplayName "HDR-Proxy-$port" -ErrorAction SilentlyContinue
    if ($rule) {
        Set-NetFirewallRule -DisplayName "HDR-Proxy-$port" -RemoteAddress $LanCidr
        Write-Host "HDR-Proxy-$port 来源限制为 $LanCidr"
    }
}
foreach ($port in @(8080, 5173)) {
    $name = "HDR-Block-$port"
    $rule = Get-NetFirewallRule -DisplayName $name -ErrorAction SilentlyContinue
    if ($rule) {
        Set-NetFirewallRule -DisplayName $name -Enabled True -Action Block -Direction Inbound -RemoteAddress Any
    } else {
        New-NetFirewallRule -DisplayName $name -Direction Inbound -Action Block -Protocol TCP `
            -LocalPort $port -RemoteAddress Any -Profile Domain, Private, Public `
            -Description "Block remote access to HDR $port" | Out-Null
    }
    Write-Host "已阻断远程 TCP $port（本机回环不受影响）"
}

# 3. 后端服务环境改为只监听回环
$key = 'HKLM:\SYSTEM\CurrentControlSet\Services\HDRBackend\Parameters'
$current = (Get-ItemProperty -Path $key -Name AppEnvironmentExtra -ErrorAction Stop).AppEnvironmentExtra
$lines = @($current)
$found = $false
$next = @()
foreach ($line in $lines) {
    if ($line -like 'SERVER_ADDRESS=*') {
        $next += 'SERVER_ADDRESS=127.0.0.1'
        $found = $true
    } else {
        $next += $line
    }
}
if (-not $found) { $next += 'SERVER_ADDRESS=127.0.0.1' }
Set-ItemProperty -Path $key -Name AppEnvironmentExtra -Value ([string[]]$next) -Type MultiString

Restart-Service -Name 'HDRBackend' -Force
if (-not (Wait-Port -port 8080 -seconds 90)) {
    throw 'HDRBackend 重启后 8080 未就绪'
}
Write-Host 'HDRBackend 已重启，监听地址应为 127.0.0.1。' -ForegroundColor Green

# 4. 验证
Start-Sleep -Seconds 2
Get-Service -Name 'HDR*' | Format-Table Name, Status, StartType -AutoSize
Get-NetTCPConnection -State Listen -LocalPort 80, 443, 8080, 5173 -ErrorAction SilentlyContinue |
    Select-Object LocalAddress, LocalPort, OwningProcess | Sort-Object LocalPort | Format-Table -AutoSize

$health = & curl.exe -sk -o NUL -w '%{http_code}' --max-time 8 'https://127.0.0.1/api/health'
Write-Host "HTTPS /api/health -> $health"
if ($health -ne '200') { throw "HTTPS 健康检查失败：$health" }

$remote8080 = Get-NetTCPConnection -State Listen -LocalPort 8080 -ErrorAction SilentlyContinue |
    Where-Object { $_.LocalAddress -notin @('127.0.0.1', '::1') }
if ($remote8080) {
    throw "8080 仍在非回环地址监听：$($remote8080.LocalAddress -join ',')"
}
if (Get-NetTCPConnection -State Listen -LocalPort 5173 -ErrorAction SilentlyContinue) {
    throw '5173 仍在监听'
}
Write-Host '暴露面收敛完成：5173 关闭，8080 仅回环，80/443 限本网段。' -ForegroundColor Green
Stop-Transcript | Out-Null
