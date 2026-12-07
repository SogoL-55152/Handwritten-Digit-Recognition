#requires -Version 5.1
<#
.SYNOPSIS
    NSSM 部署下的真实回滚演练：备份 -> 停应用 -> 删库重建 -> 导入 -> 校验 -> 启动。
.DESCRIPTION
    需要管理员权限。会短暂停止 HDRNginx/HDRBackend/HDRWorker（Nginx 依赖 Backend）；MySQL/Redis/Model 保持运行。
    失败时保持服务停止，并保留备份文件路径，避免带着空库启动。
.EXAMPLE
    powershell -ExecutionPolicy Bypass -File scripts\live-rollback-nssm.ps1
#>
param(
    [string]$BackupFile
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$runtime = 'D:\HDR-runtime'
$logDir = Join-Path $runtime 'logs'
New-Item -ItemType Directory -Force -Path $logDir | Out-Null
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
Start-Transcript -Path (Join-Path $logDir "live-rollback-$stamp.log") -Append | Out-Null

$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$principal = New-Object Security.Principal.WindowsPrincipal($identity)
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    Write-Host '需要管理员权限：请右键 PowerShell → 以管理员身份运行。' -ForegroundColor Red
    Stop-Transcript | Out-Null
    exit 1
}

$envMap = @{}
foreach ($line in Get-Content -LiteralPath (Join-Path $root 'scripts\.env') -Encoding UTF8) {
    $t = $line.Trim()
    if (-not $t -or $t.StartsWith('#') -or $t.IndexOf('=') -le 0) { continue }
    $i = $t.IndexOf('=')
    $envMap[$t.Substring(0, $i).Trim()] = $t.Substring($i + 1).Trim()
}
if ($envMap['DB_URL'] -notmatch 'jdbc:mysql://([^:/]+):(\d+)/([^?]+)') { throw 'DB_URL 无法解析' }
$dbHost = $Matches[1]
$dbPort = $Matches[2]
$schema = $Matches[3]
$dbUser = $envMap['MYSQL_ADMIN_USER']
$dbPassword = $envMap['MYSQL_ADMIN_PASSWORD']
$mysqlBin = Split-Path -Parent $envMap['MYSQLD_EXE']
$mysqlExe = Join-Path $mysqlBin 'mysql.exe'
if (-not (Test-Path -LiteralPath $mysqlExe)) { throw "找不到 $mysqlExe" }
$env:MYSQL_PWD = $dbPassword

function Invoke-Mysql {
    param([string[]]$Arguments)
    & $mysqlExe @Arguments
    if ($LASTEXITCODE -ne 0) { throw "mysql 失败（退出码 $LASTEXITCODE）：$($Arguments -join ' ')" }
}
function Get-TableCounts {
    param([string]$Db)
    $tables = & $mysqlExe --no-defaults -h $dbHost -P $dbPort -u $dbUser -N -B `
        -e "SELECT table_name FROM information_schema.tables WHERE table_schema='$Db' AND table_type='BASE TABLE' ORDER BY table_name"
    $result = [ordered]@{}
    foreach ($table in $tables) {
        $table = "$table".Trim()
        if (-not $table) { continue }
        $count = & $mysqlExe --no-defaults -h $dbHost -P $dbPort -u $dbUser -N -B `
            -e "SELECT COUNT(*) FROM ``$Db``.``$table``"
        $result[$table] = [int]("$count".Trim())
    }
    return $result
}
function Get-Checksums {
    param([string]$Db)
    $result = [ordered]@{}
    foreach ($table in @('t_v2_model', 't_user', 't_v2_dataset', 't_v2_dataset_sample', 't_v2_training_task', 'flyway_schema_history')) {
        $out = & $mysqlExe --no-defaults -h $dbHost -P $dbPort -u $dbUser -N -B `
            -e "CHECKSUM TABLE ``$Db``.``$table``"
        $result[$table] = (("$out".Trim() -split "`t")[-1])
    }
    return $result
}
function Wait-Port {
    param([int]$Port, [int]$Seconds = 90)
    $deadline = (Get-Date).AddSeconds($Seconds)
    while ((Get-Date) -lt $deadline) {
        $client = New-Object System.Net.Sockets.TcpClient
        try {
            $client.Connect('127.0.0.1', $Port)
            if ($client.Connected) { $client.Close(); return $true }
        } catch { } finally { $client.Dispose() }
        Start-Sleep -Milliseconds 500
    }
    return $false
}
function Wait-ServiceRunning {
    param([string]$Name, [int]$Seconds = 60)
    $svc = Get-Service -Name $Name
    for ($i = 0; $i -lt $Seconds; $i++) {
        $svc.Refresh()
        if ($svc.Status -eq 'Running') { return $true }
        Start-Sleep -Seconds 1
    }
    return $false
}

try {
    # 1. 备份（默认流程会同时做空库恢复校验）
    if (-not $BackupFile) {
        Write-Host '==> 先做一次已验证备份' -ForegroundColor Cyan
        & powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $PSScriptRoot 'db-backup-restore.ps1')
        if ($LASTEXITCODE -ne 0) { throw "备份/空库校验失败（退出码 $LASTEXITCODE）" }
        $BackupFile = (Get-ChildItem -LiteralPath (Join-Path $runtime 'backup') -Filter 'hdr-hdr_w2-*.sql' |
            Sort-Object LastWriteTime -Descending | Select-Object -First 1).FullName
    }
    if (-not $BackupFile -or -not (Test-Path -LiteralPath $BackupFile)) { throw "找不到备份文件：$BackupFile" }
    Write-Host "==> 使用备份：$BackupFile" -ForegroundColor Cyan

    $preCounts = Get-TableCounts -Db $schema
    $preCrc = Get-Checksums -Db $schema
    Write-Host "==> 回滚前：$($preCounts.Keys.Count) 张表" -ForegroundColor Cyan

    # 2. 停应用（Nginx 依赖 Backend，先停 Nginx；再 worker/backend）
    Write-Host '==> 停止 HDRNginx / HDRWorker / HDRBackend' -ForegroundColor Cyan
    Stop-Service -Name 'HDRNginx' -Force
    Stop-Service -Name 'HDRWorker' -Force
    Stop-Service -Name 'HDRBackend' -Force
    Start-Sleep -Seconds 2
    foreach ($name in @('HDRNginx', 'HDRWorker', 'HDRBackend')) {
        $svc = Get-Service -Name $name
        if ($svc.Status -ne 'Stopped') { throw "$name 未停止（$($svc.Status)），拒绝删库" }
    }
    if (Get-NetTCPConnection -State Listen -LocalPort 8080 -ErrorAction SilentlyContinue) {
        throw '8080 仍在监听，拒绝删库'
    }

    # 3. 删库重建并导入
    Write-Host '==> 删除并重建 hdr_w2，导入备份' -ForegroundColor Cyan
    Invoke-Mysql -Arguments @('--no-defaults', '-h', $dbHost, '-P', $dbPort, '-u', $dbUser, '--default-character-set=utf8mb4',
        '-e', "DROP DATABASE IF EXISTS ``$schema``; CREATE DATABASE ``$schema`` CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci")
    $importErr = Join-Path $logDir "live-import-$stamp.err.log"
    $import = Start-Process -FilePath $mysqlExe -ArgumentList @(
        '--no-defaults', '-h', $dbHost, '-P', $dbPort, '-u', $dbUser,
        '--default-character-set=utf8mb4', $schema
    ) -RedirectStandardInput $BackupFile -RedirectStandardError $importErr -PassThru -NoNewWindow -Wait
    if ($import.ExitCode -ne 0) { throw "导入失败（退出码 $($import.ExitCode)），见 $importErr" }

    # 4. 校验
    $postCounts = Get-TableCounts -Db $schema
    $postCrc = Get-Checksums -Db $schema
    $countDiff = 0
    foreach ($table in $preCounts.Keys) {
        $a = $preCounts[$table]
        $b = if ($postCounts.Contains($table)) { $postCounts[$table] } else { 0 }
        if ($a -ne $b) { Write-Warning "$table 行数：$a -> $b"; $countDiff++ }
    }
    $crcDiff = 0
    foreach ($table in $preCrc.Keys) {
        if ($preCrc[$table] -ne $postCrc[$table]) { Write-Warning "$table CHECKSUM：$($preCrc[$table]) -> $($postCrc[$table])"; $crcDiff++ }
    }
    Write-Host "==> 校验：表数=$($postCounts.Keys.Count) 行数差异=$countDiff CHECKSUM差异=$crcDiff" -ForegroundColor Cyan
    if ($countDiff -ne 0 -or $crcDiff -ne 0) { throw '恢复后数据与回滚前不一致' }

    # 5. 启动应用
    Write-Host '==> 启动 HDRBackend / HDRWorker / HDRNginx' -ForegroundColor Cyan
    Start-Service -Name 'HDRBackend'
    if (-not (Wait-Port -Port 8080 -Seconds 90)) { throw 'HDRBackend 8080 未就绪' }
    Start-Service -Name 'HDRWorker'
    if (-not (Wait-ServiceRunning -Name 'HDRWorker' -Seconds 60)) { throw 'HDRWorker 未运行' }
    Start-Service -Name 'HDRNginx'
    if (-not (Wait-Port -Port 443 -Seconds 60)) { throw 'HDRNginx 443 未就绪' }

    $health = & curl.exe -s --max-time 10 'http://127.0.0.1:8080/api/health'
    Write-Host "backend health: $health"
    if ($health -notmatch '"status":"UP"') { throw '后端健康检查未通过' }
    $httpsHealth = & curl.exe -sk --max-time 10 'https://127.0.0.1/api/health'
    Write-Host "https health: $httpsHealth"
    if ($httpsHealth -notmatch '"status":"UP"') { throw 'HTTPS 反代健康检查未通过' }

    Write-Host '==> LIVE ROLLBACK OK' -ForegroundColor Green
}
finally {
    Remove-Item Env:\MYSQL_PWD -ErrorAction SilentlyContinue
    Stop-Transcript | Out-Null
}
