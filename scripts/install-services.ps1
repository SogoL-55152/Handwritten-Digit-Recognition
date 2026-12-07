#requires -Version 5.1
<#
.SYNOPSIS
    将 HDR Windows 原生栈注册为 NSSM 服务（需要管理员）。
.DESCRIPTION
    服务：HDRMySQL、HDRRedis、HDRModel、HDRBackend、HDRWorker、HDRNginx；HDRFrontend 仅在 -WithFrontend 时安装（开发用）。
    会自动停止当前用户进程、禁用登录自启快捷方式，安装后按依赖顺序启动并做端口检查。
.EXAMPLE
    powershell -ExecutionPolicy Bypass -File scripts\install-services.ps1
    powershell -ExecutionPolicy Bypass -File scripts\install-services.ps1 -Uninstall
#>
param(
    [switch]$Uninstall,
    [switch]$WithFrontend,
    [string]$NssmPath = 'D:\HDR-tools\nssm\nssm-2.24\win64\nssm.exe'
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$runtime = 'D:\HDR-runtime'
$logDir = Join-Path $runtime 'logs'
New-Item -ItemType Directory -Force -Path $logDir | Out-Null
$transcript = Join-Path $logDir 'install-services.log'
Start-Transcript -Path $transcript -Append | Out-Null

$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$principal = New-Object Security.Principal.WindowsPrincipal($identity)
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    Write-Host '需要管理员权限：请右键 PowerShell → 以管理员身份运行本脚本。' -ForegroundColor Red
    Stop-Transcript | Out-Null
    exit 1
}
if (-not (Test-Path -LiteralPath $NssmPath)) {
    throw "找不到 NSSM：$NssmPath"
}

$envFile = Join-Path $root 'scripts\.env'
if (-not (Test-Path -LiteralPath $envFile)) { throw "找不到 $envFile" }
$map = @{}
foreach ($line in Get-Content -LiteralPath $envFile) {
    $t = $line.Trim()
    if (-not $t -or $t.StartsWith('#') -or $t.IndexOf('=') -le 0) { continue }
    $i = $t.IndexOf('=')
    $map[$t.Substring(0, $i).Trim()] = $t.Substring($i + 1).Trim()
}

function Get-Env([string]$key, [string]$default = '') {
    if ($map.ContainsKey($key) -and $map[$key]) { return $map[$key] }
    return $default
}
function Env-Pairs([string[]]$keys) {
    $pairs = @()
    foreach ($k in $keys) {
        if ($map.ContainsKey($k) -and $map[$k]) { $pairs += "$k=$($map[$k])" }
    }
    return $pairs
}

$services = @('HDRMySQL', 'HDRRedis', 'HDRModel', 'HDRBackend', 'HDRWorker', 'HDRFrontend', 'HDRNginx')
$mysqlExe = Get-Env 'MYSQLD_EXE' (Join-Path (Get-Env 'MYSQL_BASEDIR') 'bin\mysqld.exe')
$mysqlBase = Get-Env 'MYSQL_BASEDIR' (Split-Path -Parent (Split-Path -Parent $mysqlExe))
$mysqlData = Get-Env 'MYSQL_DATADIR' (Join-Path $runtime 'mysql\data')
$redisExe = Get-Env 'REDIS_SERVER_EXE'
$redisCli = Get-Env 'REDIS_CLI_EXE'
$python = Get-Env 'PYTHON'
$node = Get-Env 'NODE' 'D:\nodejs\node.exe'
$javaHome = Get-Env 'JAVA_HOME'
$javaExe = Join-Path $javaHome 'bin\java.exe'
$jar = Join-Path $root 'backend\target\hdr-backend-0.1.0-SNAPSHOT.jar'
$viteEntry = Join-Path $root 'frontend\node_modules\vite\bin\vite.js'
$nginxExe = 'D:\HDR-tools\nginx\nginx-1.27.5\nginx.exe'
$nginxPrefix = 'D:/HDR-tools/nginx/nginx-1.27.5/'
$weights = Get-Env 'WEIGHTS_DIR' (Join-Path $root 'model-service\weights')
$registry = Get-Env 'MODEL_REGISTRY_PATH' (Join-Path $weights 'registry.json')
$trainingData = Get-Env 'TRAINING_DATA_DIR' (Join-Path $root 'model-service\data\MNIST\raw')
$serverPort = [int](Get-Env 'SERVER_PORT' '8080')
$modelPort = [int](Get-Env 'MODEL_PORT' '5001')
$webPort = [int](Get-Env 'WEB_PORT' '5173')
$mysqlPort = [int](Get-Env 'MYSQL_PORT' '13316')
$redisPort = [int](Get-Env 'REDIS_PORT' '16379')

function Invoke-Nssm([string[]]$NssmArgs) {
    & $NssmPath @NssmArgs
    if ($LASTEXITCODE -ne 0) { throw "nssm $($NssmArgs -join ' ') 失败（退出码 $LASTEXITCODE）" }
}
function Stop-ServiceIfExists([string]$name) {
    $svc = Get-Service -Name $name -ErrorAction SilentlyContinue
    if (-not $svc) { return }
    if ($svc.Status -ne 'Stopped') {
        & sc.exe stop $name | Out-Null
        for ($i = 0; $i -lt 40; $i++) {
            Start-Sleep -Milliseconds 500
            $svc.Refresh()
            if ($svc.Status -eq 'Stopped') { break }
        }
    }
    # NSSM 有时不响应 SCM stop；强制结束服务进程树后再删除。
    if ($svc.Status -ne 'Stopped') {
        $svcInfo = Get-CimInstance Win32_Service -Filter "Name='$name'" -ErrorAction SilentlyContinue
        if ($svcInfo -and $svcInfo.ProcessId -gt 0) {
            & taskkill.exe /T /F /PID $svcInfo.ProcessId 2>$null | Out-Null
            Start-Sleep -Seconds 2
        }
    }
    & sc.exe delete $name | Out-Null
    for ($i = 0; $i -lt 30; $i++) {
        Start-Sleep -Seconds 1
        if (-not (Get-Service -Name $name -ErrorAction SilentlyContinue)) { return }
        $svcInfo = Get-CimInstance Win32_Service -Filter "Name='$name'" -ErrorAction SilentlyContinue
        if ($i -eq 5 -and $svcInfo -and $svcInfo.ProcessId -gt 0) {
            & taskkill.exe /T /F /PID $svcInfo.ProcessId 2>$null | Out-Null
        }
    }
    throw "服务 $name 删除超时，仍存在"
}
function Wait-Port([int]$port, [int]$seconds = 90) {
    $deadline = (Get-Date).AddSeconds($seconds)
    while ((Get-Date) -lt $deadline) {
        $client = New-Object System.Net.Sockets.TcpClient
        try {
            $client.Connect('127.0.0.1', $port)
            if ($client.Connected) { $client.Close(); return $true }
        } catch { } finally { $client.Dispose() }
        Start-Sleep -Milliseconds 800
    }
    return $false
}

if ($Uninstall) {
    foreach ($name in $services) { Stop-ServiceIfExists $name }
    $lnk = Join-Path ([Environment]::GetFolderPath('Startup')) 'HDR-StartAll.lnk.disabled'
    if (Test-Path -LiteralPath $lnk) {
        Rename-Item -LiteralPath $lnk -NewName 'HDR-StartAll.lnk' -Force
    }
    Write-Host '已移除 HDR 服务，登录自启已恢复。' -ForegroundColor Green
    Stop-Transcript | Out-Null
    exit 0
}

# 1. 停掉现有用户进程，释放端口
Write-Host '== 停止现有 HDR 用户进程 ==' -ForegroundColor Cyan
$targets = Get-CimInstance Win32_Process | Where-Object {
    ($_.Name -eq 'mysqld.exe' -and $_.CommandLine -match 'data8') -or
    ($_.Name -eq 'redis-server.exe') -or
    ($_.Name -eq 'java.exe' -and $_.CommandLine -match 'hdr-backend') -or
    ($_.Name -eq 'python.exe' -and ($_.CommandLine -match 'model-service\\serve.py' -or $_.CommandLine -match 'celery_app')) -or
    ($_.Name -eq 'node.exe' -and $_.CommandLine -match 'vite.js') -or
    ($_.Name -eq 'nginx.exe')
}
foreach ($proc in $targets) {
    try {
        Stop-Process -Id $proc.ProcessId -Force -ErrorAction Stop
        Write-Host "  停止 PID $($proc.ProcessId) $($proc.Name)"
    } catch {
        Write-Warning "  无法停止 PID $($proc.ProcessId)：$($_.Exception.Message)"
    }
}
Start-Sleep -Seconds 3
foreach ($port in @($mysqlPort, $redisPort, $modelPort, $serverPort, $webPort)) {
    if (-not (Wait-Port -port $port -seconds 2)) { Write-Host "  端口 $port 已释放" } else { Write-Warning "  端口 $port 仍在监听" }
}

# 2. 禁用登录自启，避免与服务重复
$lnk = Join-Path ([Environment]::GetFolderPath('Startup')) 'HDR-StartAll.lnk'
if (Test-Path -LiteralPath $lnk) {
    Rename-Item -LiteralPath $lnk -NewName 'HDR-StartAll.lnk.disabled' -Force
    Write-Host '  已禁用登录自启快捷方式（卸载时恢复）'
}

# 3. 定义并安装服务
Write-Host '== 注册 NSSM 服务 ==' -ForegroundColor Cyan
function Install-Service {
    param(
        [string]$Name,
        [string]$Exe,
        [string]$Arguments,
        [string]$WorkDir,
        [string]$Description,
        [string[]]$EnvPairs,
        [string]$Deps
    )
    & $NssmPath install $Name $Exe | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "安装服务 $Name 失败" }
    Invoke-Nssm @('set', $Name, 'AppParameters', $Arguments)
    Invoke-Nssm @('set', $Name, 'AppDirectory', $WorkDir)
    Invoke-Nssm @('set', $Name, 'DisplayName', $Name)
    Invoke-Nssm @('set', $Name, 'Description', $Description)
    Invoke-Nssm @('set', $Name, 'Start', 'SERVICE_AUTO_START')
    Invoke-Nssm @('set', $Name, 'AppNoConsole', '1')
    Invoke-Nssm @('set', $Name, 'AppExit', 'Default', 'Restart')
    Invoke-Nssm @('set', $Name, 'AppRestartDelay', '5000')
    Invoke-Nssm @('set', $Name, 'AppThrottle', '5000')
    Invoke-Nssm @('set', $Name, 'AppStdout', (Join-Path $logDir "svc-$Name.out.log"))
    Invoke-Nssm @('set', $Name, 'AppStderr', (Join-Path $logDir "svc-$Name.err.log"))
    Invoke-Nssm @('set', $Name, 'AppRotateFiles', '1')
    Invoke-Nssm @('set', $Name, 'AppRotateBytes', '10485760')
    if ($EnvPairs -and $EnvPairs.Count -gt 0) {
        Invoke-Nssm (@('set', $Name, 'AppEnvironmentExtra') + $EnvPairs)
    }
    if ($Deps) {
        $depArgs = @('set', $Name, 'DependOnService') + @($Deps -split '\s+' | Where-Object { $_ })
        Invoke-Nssm $depArgs
    }
    Write-Host "  已注册 $Name"
}

foreach ($name in $services) { Stop-ServiceIfExists $name }

$backendEnv = @(Env-Pairs @(
    'SERVER_ADDRESS', 'SERVER_PORT', 'SPRING_PROFILES_ACTIVE', 'HDR_PILOT_ENABLED',
    'HDR_LEGACY_AUTH_ENABLED', 'HDR_LEGACY_BOOTSTRAP_ENABLED', 'DB_URL', 'DB_USERNAME',
    'DB_PASSWORD', 'V2_JWT_SECRET', 'JWT_SECRET', 'MODEL_SERVICE_URL', 'MODEL_INTERNAL_TOKEN',
    'REDIS_URL', 'REDIS_HOST', 'REDIS_PORT', 'HDR_COLLECTED_DIR', 'HDR_RECOGNITION_DIR',
    'HDR_TRAINING_DATA_DIR', 'HDR_IMPORT_ROOT', 'HDR_IMPORT_PYTHON', 'HDR_IMPORT_SCRIPT',
    'TRAINING_CALLBACK_URL', 'PYTHONIOENCODING'
))
if (-not ($backendEnv -match '^SERVER_ADDRESS=')) { $backendEnv += 'SERVER_ADDRESS=0.0.0.0' }
foreach ($key in @($map.Keys | Where-Object { $_ -like 'W2_*' })) { $backendEnv += "$key=$($map[$key])" }
$modelEnv = @(Env-Pairs @(
    'WEIGHTS_DIR', 'MODEL_REGISTRY_PATH', 'MODEL_INTERNAL_TOKEN', 'RECOGNITION_MIN_CONFIDENCE',
    'RECOGNITION_MIN_MARGIN', 'OMP_NUM_THREADS', 'MKL_NUM_THREADS', 'HDR_PREPROCESS_DESPECKLE',
    'HDR_PREPROCESS_UPSCALE', 'PYTHONIOENCODING'
)) + @("HOST=127.0.0.1", "PORT=$modelPort")
$workerEnv = @(Env-Pairs @(
    'REDIS_URL', 'REDIS_HOST', 'REDIS_PORT', 'MODEL_INTERNAL_TOKEN', 'TRAINING_CALLBACK_URL',
    'WEIGHTS_DIR', 'MODEL_REGISTRY_PATH', 'TRAINING_DATA_DIR', 'HDR_TRAINING_DATA_DIR',
    'OMP_NUM_THREADS', 'MKL_NUM_THREADS', 'PYTHONIOENCODING'
))
$frontendEnv = @()

Install-Service -Name 'HDRMySQL' -Exe $mysqlExe -Arguments (
    "--no-defaults --basedir=`"$mysqlBase`" --datadir=`"$mysqlData`" --port=$mysqlPort --bind-address=127.0.0.1 --mysqlx=OFF --default-time-zone=+00:00"
) -WorkDir $mysqlBase -Description 'HDR MySQL 8' -EnvPairs @() -Deps ''
Install-Service -Name 'HDRRedis' -Exe $redisExe -Arguments (
    "--port $redisPort --bind 127.0.0.1 --appendonly no"
) -WorkDir (Split-Path -Parent $redisExe) -Description 'HDR Redis' -EnvPairs @() -Deps ''
Install-Service -Name 'HDRModel' -Exe $python -Arguments (
    "-I `"$(Join-Path $root 'model-service\serve.py')`""
) -WorkDir $root -Description 'HDR model service' -EnvPairs $modelEnv -Deps ''
Install-Service -Name 'HDRBackend' -Exe $javaExe -Arguments (
    "-Dfile.encoding=UTF-8 -jar `"$jar`""
) -WorkDir $root -Description 'HDR Spring Boot backend' -EnvPairs $backendEnv -Deps 'HDRMySQL HDRRedis HDRModel'
Install-Service -Name 'HDRWorker' -Exe $python -Arguments (
    "-m celery -A celery_app:celery_app worker --pool=solo -Q training --loglevel=INFO --hostname hdr-worker-1@%h"
) -WorkDir (Join-Path $root 'model-service') -Description 'HDR training worker' -EnvPairs $workerEnv -Deps 'HDRRedis HDRBackend'
if ($WithFrontend) {
    Install-Service -Name 'HDRFrontend' -Exe $node -Arguments (
        "`"$viteEntry`" --host 0.0.0.0 --port $webPort --strictPort"
    ) -WorkDir (Join-Path $root 'frontend') -Description 'HDR admin frontend (Vite, dev only)' -EnvPairs $frontendEnv -Deps 'HDRBackend'
}

Install-Service -Name 'HDRNginx' -Exe $nginxExe -Arguments (
    "-p `"$nginxPrefix`" -c conf/nginx.conf"
) -WorkDir (Split-Path -Parent $nginxExe) -Description 'HDR host reverse proxy (80/443)' -EnvPairs @() -Deps 'HDRBackend'

# Allow 80/443 inbound; mini program needs public HTTPS, local admin can restrict later.
foreach ($port in @(80, 443)) {
    $ruleName = "HDR-Proxy-$port"
    if (-not (Get-NetFirewallRule -DisplayName $ruleName -ErrorAction SilentlyContinue)) {
        New-NetFirewallRule -DisplayName $ruleName -Direction Inbound -Action Allow -Protocol TCP `
            -LocalPort $port -Profile Domain, Private, Public `
            -Description "HDR host reverse proxy TCP $port" | Out-Null
    }
}

# 4. 按依赖启动
Write-Host '== 启动服务 ==' -ForegroundColor Cyan
$startOrder = @('HDRMySQL', 'HDRRedis', 'HDRModel', 'HDRBackend', 'HDRWorker')
if ($WithFrontend) { $startOrder += 'HDRFrontend' }
$startOrder += 'HDRNginx'
foreach ($name in $startOrder) {
    & $NssmPath start $name | Out-Null
    $svc = Get-Service -Name $name
    for ($i = 0; $i -lt 60; $i++) {
        $svc.Refresh()
        if ($svc.Status -eq 'Running') { break }
        Start-Sleep -Seconds 1
    }
    if ($svc.Status -ne 'Running') {
        throw "启动 $name 失败（当前状态 $($svc.Status)）"
    }
    Write-Host "  已启动 $name"
}

$checks = @(
    @{ Name = 'MySQL'; Port = $mysqlPort },
    @{ Name = 'Redis'; Port = $redisPort },
    @{ Name = 'Model'; Port = $modelPort },
    @{ Name = 'Backend'; Port = $serverPort },
    @{ Name = 'ProxyHTTP'; Port = 80 },
    @{ Name = 'ProxyHTTPS'; Port = 443 }
)
if ($WithFrontend) { $checks += @{ Name = 'Frontend'; Port = $webPort } }
$failed = @()
foreach ($c in $checks) {
    if (Wait-Port -port $c.Port -seconds 120) {
        Write-Host "  [OK] $($c.Name) :$($c.Port)"
    } else {
        Write-Host "  [FAIL] $($c.Name) :$($c.Port)" -ForegroundColor Red
        $failed += $c.Name
    }
}

Get-Service -Name 'HDR*' | Format-Table Name, Status, StartType -AutoSize
Get-Process -Name mysqld, redis-server, java, node, python -ErrorAction SilentlyContinue |
    Where-Object { $_.Path -match 'HDR|nodejs|jdk-17|\.venv' } |
    Select-Object Id, ProcessName, Path | Format-Table -AutoSize

if ($failed.Count -gt 0) {
    Write-Host "以下服务端口未就绪：$($failed -join ', ')" -ForegroundColor Red
    Get-ChildItem $logDir -Filter 'svc-HDR*.err.log' | ForEach-Object {
        Write-Host "--- $($_.Name) ---" -ForegroundColor Yellow
        Get-Content $_.FullName -Tail 15
    }
    Stop-Transcript | Out-Null
    exit 1
}

Write-Host '全部 HDR 服务已就绪。' -ForegroundColor Green
Stop-Transcript | Out-Null
