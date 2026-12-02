#requires -Version 5.1
<#
.SYNOPSIS
    放行管理员端跨机访问（5173 前端、8080 后端）。
.DESCRIPTION
    需要以管理员身份运行。默认只允许 -AdminIp 指定的来源地址；
    可以是单个 IP（如 10.63.32.50）或网段（如 10.63.32.0/24）。
.EXAMPLE
    powershell -ExecutionPolicy Bypass -File scripts\open-lan-access.ps1 -AdminIp 10.63.32.50
#>
param(
    [Parameter(Mandatory = $true)][string]$AdminIp,
    [int[]]$Ports = @(5173, 8080)
)

$ErrorActionPreference = 'Stop'
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$principal = New-Object Security.Principal.WindowsPrincipal($identity)
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    Write-Host '需要管理员权限：请右键 PowerShell → 以管理员身份运行，再执行本脚本。' -ForegroundColor Red
    exit 1
}

foreach ($port in $Ports) {
    $name = "HDR-Admin-$port"
    Get-NetFirewallRule -DisplayName $name -ErrorAction SilentlyContinue | Remove-NetFirewallRule
    New-NetFirewallRule `
        -DisplayName $name `
        -Direction Inbound `
        -Action Allow `
        -Protocol TCP `
        -LocalPort $port `
        -RemoteAddress $AdminIp `
        -Profile Domain, Private, Public `
        -Description "HDR admin access on TCP $port from $AdminIp" | Out-Null
    Write-Host "已放行 TCP $port，来源 $AdminIp" -ForegroundColor Green
}

$broad = Get-NetFirewallRule -Direction Inbound -Action Allow -Enabled True -ErrorAction SilentlyContinue |
    Where-Object { $_.DisplayName -match 'Node\.js|OpenJDK' }
if ($broad) {
    Write-Warning '检测到程序级放行规则（Node.js/OpenJDK）。它们可能仍允许任意来源访问 5173/8080；要做到“仅管理员 IP”，需配合 IIS/nginx 反代或禁用这些规则。'
    $broad | Select-Object DisplayName, Profile | Format-Table -AutoSize
}

Get-NetFirewallRule -DisplayName 'HDR-Admin-*' |
    Select-Object DisplayName, Enabled, Direction, Action, Profile |
    Format-Table -AutoSize
