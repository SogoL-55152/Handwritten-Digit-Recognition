#requires -Version 5.1
<#
.SYNOPSIS
    按反向顺序停止 NSSM 托管的 HDR 服务。
.DESCRIPTION
    需要管理员权限。停止顺序：HDRFrontend（若在运行）→ HDRNginx → HDRWorker →
    HDRBackend → HDRModel → HDRRedis → HDRMySQL。不会删除数据库、权重或日志。
.EXAMPLE
    powershell -ExecutionPolicy Bypass -File scripts\stop-hdr-services.ps1
.EXAMPLE
    powershell -ExecutionPolicy Bypass -File scripts\stop-hdr-services.ps1 -CheckOnly
#>
[CmdletBinding()]
param(
    [switch]$CheckOnly
)

$ErrorActionPreference = 'Stop'
$services = @('HDRFrontend', 'HDRNginx', 'HDRWorker', 'HDRBackend', 'HDRModel', 'HDRRedis', 'HDRMySQL')

function Write-Status([string]$tag, [string]$message, [string]$color = 'Gray') {
    Write-Host ("[{0}] {1}" -f $tag, $message) -ForegroundColor $color
}

function Test-Admin {
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    $principal = New-Object Security.Principal.WindowsPrincipal($identity)
    return $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

if ($CheckOnly) {
    Write-Status 'INFO' '只检查，不停止。' 'Cyan'
    Get-Service -Name $services -ErrorAction SilentlyContinue |
        Format-Table Name, Status, StartType -AutoSize
    exit 0
}

if (-not (Test-Admin)) {
    Write-Status 'FAIL' '需要管理员权限：请右键 PowerShell → 以管理员身份运行。' 'Red'
    exit 1
}

foreach ($name in $services) {
    $service = Get-Service -Name $name -ErrorAction SilentlyContinue
    if (-not $service) { continue }
    if ($service.Status -eq 'Stopped') {
        Write-Host "  $name 已停止"
        continue
    }
    Write-Host "  停止 $name ..."
    Stop-Service -Name $name -Force
    $deadline = (Get-Date).AddSeconds(60)
    while ((Get-Date) -lt $deadline) {
        $service.Refresh()
        if ($service.Status -eq 'Stopped') { break }
        Start-Sleep -Seconds 1
    }
    if ($service.Status -eq 'Stopped') {
        Write-Status 'PASS' "$name 已停止" 'Green'
    } else {
        Write-Status 'WARN' "$name 当前状态：$($service.Status)" 'Yellow'
    }
}

Get-Service -Name $services -ErrorAction SilentlyContinue |
    Format-Table Name, Status, StartType -AutoSize
Write-Status 'PASS' 'HDR 服务停止流程完成。' 'Green'
exit 0
