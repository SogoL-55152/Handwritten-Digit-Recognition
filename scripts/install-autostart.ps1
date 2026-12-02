#requires -Version 5.1
<#
.SYNOPSIS
    安装/移除 Windows 登录自启（当前用户，不需要管理员）。
.DESCRIPTION
    在用户 Startup 文件夹创建 HDR-StartAll.lnk，登录后隐藏运行
    scripts\start-all-hidden.vbs -> scripts\start-all.ps1。
.EXAMPLE
    powershell -ExecutionPolicy Bypass -File scripts\install-autostart.ps1
    powershell -ExecutionPolicy Bypass -File scripts\install-autostart.ps1 -Remove
#>
param(
    [switch]$Remove
)

$ErrorActionPreference = 'Stop'
$startup = [Environment]::GetFolderPath('Startup')
$link = Join-Path $startup 'HDR-StartAll.lnk'

if ($Remove) {
    if (Test-Path -LiteralPath $link) {
        Remove-Item -LiteralPath $link -Force
        Write-Host "已移除登录自启：$link" -ForegroundColor Green
    } else {
        Write-Host "未安装登录自启：$link" -ForegroundColor Yellow
    }
    exit 0
}

$repo = Split-Path -Parent $PSScriptRoot
$vbs = Join-Path $repo 'scripts\start-all-hidden.vbs'
if (-not (Test-Path -LiteralPath $vbs)) {
    throw "找不到 $vbs"
}

$shell = New-Object -ComObject WScript.Shell
$shortcut = $shell.CreateShortcut($link)
$shortcut.TargetPath = Join-Path $env:WINDIR 'System32\wscript.exe'
$shortcut.Arguments = '"' + $vbs + '"'
$shortcut.WorkingDirectory = $repo
$shortcut.WindowStyle = 7
$shortcut.Description = 'HDR admin stack - start at logon'
$shortcut.Save()

Write-Host "已安装登录自启：$link" -ForegroundColor Green
Write-Host "目标：wscript.exe $vbs" -ForegroundColor Gray
Write-Host "登录后约 15 秒开始启动；日志在 D:\HDR-runtime\logs" -ForegroundColor Gray
Write-Host "移除：powershell -ExecutionPolicy Bypass -File scripts\install-autostart.ps1 -Remove" -ForegroundColor Gray
