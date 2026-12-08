#requires -Version 5.1
<#
.SYNOPSIS
    配置并验收“热点跨机”访问：只临时放行热点网段的 80/443。
.DESCRIPTION
    适用拓扑：手机开个人热点，主机和测试设备（另一台手机/电脑）都连这个手机热点。
    主机不自己开热点。脚本不开启热点，只做：
      1. 发现主机 WLAN 的手机热点 IPv4（或使用 -HostIp 指定）并推导热点网段；
      2. 创建/更新 HDR-Hotspot-80/443，来源仅该手机热点网段（拒绝 Any）；
      3. 验证 443 监听、主机热点 IP 的 TCP/HTTPS、8080 等仍只回环；
      4. 写 JSON 证据；-Remove 一键撤销，不残留热点放行。
.EXAMPLE
    powershell -ExecutionPolicy Bypass -File scripts\setup-hotspot-access.ps1 -CheckOnly
.EXAMPLE
    powershell -ExecutionPolicy Bypass -File scripts\setup-hotspot-access.ps1
.EXAMPLE
    powershell -ExecutionPolicy Bypass -File scripts\setup-hotspot-access.ps1 -HostIp 192.168.43.100 -Cidr 192.168.43.0/24
.EXAMPLE
    powershell -ExecutionPolicy Bypass -File scripts\setup-hotspot-access.ps1 -HostIp 172.20.10.2 -Cidr 172.20.10.0/28
.EXAMPLE
    powershell -ExecutionPolicy Bypass -File scripts\setup-hotspot-access.ps1 -Remove
#>
[CmdletBinding()]
param(
    [string]$HostIp,
    [string]$Cidr,
    [string]$InterfaceAlias,
    [switch]$CheckOnly,
    [switch]$Remove,
    [string]$EvidencePath,
    [int]$HttpsTimeoutSeconds = 15
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$now = Get-Date
$failures = New-Object 'System.Collections.Generic.List[string]'
$blocked = $false
$hostIpPresent = $false
$selected = $null
$effectiveCidr = $null
$parsedCidr = $null
$healthStatus = $null
$loginStatus = $null
$tcp443 = $false

function Write-Status([string]$tag, [string]$message, [string]$color = 'Gray') {
    Write-Host ("[{0}] {1}" -f $tag, $message) -ForegroundColor $color
}

function Test-Admin {
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    $principal = New-Object Security.Principal.WindowsPrincipal($identity)
    return $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

function Test-IPv4([string]$value) {
    $parsed = $null
    if (-not [System.Net.IPAddress]::TryParse($value, [ref]$parsed)) { return $false }
    return $parsed.AddressFamily -eq [System.Net.Sockets.AddressFamily]::InterNetwork
}

function Test-PrivateIPv4([string]$ip) {
    $bytes = [System.Net.IPAddress]::Parse($ip).GetAddressBytes()
    if ($bytes[0] -eq 10) { return $true }
    if ($bytes[0] -eq 172 -and $bytes[1] -ge 16 -and $bytes[1] -le 31) { return $true }
    if ($bytes[0] -eq 192 -and $bytes[1] -eq 168) { return $true }
    return $false
}

function Get-NetworkAddress([string]$ip, [int]$prefix) {
    $bytes = [System.Net.IPAddress]::Parse($ip).GetAddressBytes()
    for ($index = 0; $index -lt 4; $index++) {
        $bits = [Math]::Min(8, [Math]::Max(0, $prefix - ($index * 8)))
        if ($bits -eq 0) {
            $bytes[$index] = 0
        } elseif ($bits -lt 8) {
            $mask = (0xFF -shl (8 - $bits)) -band 0xFF
            $bytes[$index] = $bytes[$index] -band $mask
        }
    }
    return ([System.Net.IPAddress]::new($bytes)).ToString()
}

function Parse-Cidr([string]$value) {
    $match = [regex]::Match($value.Trim(), '^(\d{1,3}(?:\.\d{1,3}){3})/(\d{1,2})$')
    if (-not $match.Success) { throw 'CIDR 格式应为 192.168.43.0/24' }
    $ip = $match.Groups[1].Value
    $prefix = [int]$match.Groups[2].Value
    if (-not (Test-IPv4 $ip)) { throw "CIDR 地址不是 IPv4：$ip" }
    if ($prefix -lt 16 -or $prefix -gt 32) { throw 'CIDR 前缀必须在 /16–/32 之间（热点通常 /24 或 /28）' }
    if (-not (Test-PrivateIPv4 $ip)) { throw 'CIDR 必须是私网地址（10/8、172.16/12、192.168/16）' }
    $network = Get-NetworkAddress $ip $prefix
    return [pscustomobject]@{ Network = $network; Prefix = $prefix; Cidr = "$network/$prefix" }
}

function Test-IpInCidr([string]$ip, [string]$network, [int]$prefix) {
    return (Get-NetworkAddress $ip $prefix) -eq $network
}

function Get-PhoneHotspotCandidates {
    $excludedAlias = 'Loopback|Bluetooth|Mihomo|Tailscale|vEthernet|VMware|VirtualBox|Hyper-V|WSL|Docker|Npcap|TAP|VPN'
    $rows = @()
    $addresses = @(Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue | Where-Object {
        $_.IPAddress -notlike '127.*' -and
        $_.IPAddress -notlike '169.254.*' -and
        $_.IPAddress -notlike '198.18.*' -and
        $_.AddressState -eq 'Preferred' -and
        $_.InterfaceAlias -notmatch $excludedAlias -and
        $_.InterfaceAlias -match 'WLAN|Wi-Fi|无线'
    })
    foreach ($address in $addresses) {
        $ip = [string]$address.IPAddress
        $alias = [string]$address.InterfaceAlias
        $score = 1
        $reason = '其他 WLAN 地址'
        if ($ip -match '^192\.168\.') {
            $score = 60
            $reason = '手机热点常见网段（192.168.x）'
        } elseif ($ip -match '^172\.(1[6-9]|2[0-9]|3[01])\.') {
            $score = 50
            $reason = 'iPhone/部分手机热点（172.16/12）'
        } elseif ($ip -match '^10\.63\.') {
            $score = 5
            $reason = '校园网 10.63/16，不是手机热点'
        } elseif ($ip -match '^10\.') {
            $score = 5
            $reason = '10/8 私网（可能是校园网或手机热点，需 -HostIp）'
        }
        $rows += [pscustomobject]@{
            InterfaceAlias = $alias
            IPAddress = $ip
            PrefixLength = [int]$address.PrefixLength
            Score = $score
            LikelyHotspot = ($score -ge 40)
            Reason = $reason
        }
    }
    return @($rows | Sort-Object Score -Descending)
}

function ConvertTo-Cidr([string]$value) {
    $text = ([string]$value).Trim()
    $match = [regex]::Match($text, '^(\d{1,3}(?:\.\d{1,3}){3})/(\d{1,3}(?:\.\d{1,3}){3})$')
    if (-not $match.Success) { return $text }
    $ip = $match.Groups[1].Value
    $mask = $match.Groups[2].Value
    if (-not (Test-IPv4 $ip) -or -not (Test-IPv4 $mask)) { return $text }
    $bytes = [System.Net.IPAddress]::Parse($mask).GetAddressBytes()
    $prefix = 0
    $seenZero = $false
    foreach ($byte in $bytes) {
        for ($bit = 7; $bit -ge 0; $bit--) {
            $set = (($byte -shr $bit) -band 1) -eq 1
            if ($set) {
                if ($seenZero) { return $text }
                $prefix++
            } else {
                $seenZero = $true
            }
        }
    }
    return ("{0}/{1}" -f (Get-NetworkAddress $ip $prefix), $prefix)
}

function Get-RuleAddresses([string]$name) {
    $rule = Get-NetFirewallRule -DisplayName $name -ErrorAction SilentlyContinue
    if (-not $rule) { return @() }
    $addresses = @()
    foreach ($filter in @($rule | Get-NetFirewallAddressFilter)) {
        foreach ($address in @($filter.RemoteAddress)) { $addresses += (ConvertTo-Cidr ([string]$address)) }
    }
    return @($addresses | Select-Object -Unique)
}

function Set-HotspotRule([int]$port, [string]$remoteCidr) {
    if ($remoteCidr -in @('Any', '0.0.0.0/0', '::/0')) {
        throw "拒绝把热点规则放开到 $remoteCidr"
    }
    $name = "HDR-Hotspot-$port"
    $existing = Get-NetFirewallRule -DisplayName $name -ErrorAction SilentlyContinue
    if ($existing) { Remove-NetFirewallRule -DisplayName $name -ErrorAction Stop }
    New-NetFirewallRule `
        -DisplayName $name `
        -Direction Inbound `
        -Action Allow `
        -Protocol TCP `
        -LocalPort $port `
        -RemoteAddress $remoteCidr `
        -Profile Domain, Private, Public `
        -Description "HDR temporary hotspot access on TCP $port; source is the hotspot subnet $remoteCidr" | Out-Null
    Write-Status 'PASS' "已创建/更新 $name（来源：$remoteCidr）" 'Green'
    return $name
}

function Remove-HotspotRules {
    $removed = @()
    foreach ($port in @(80, 443)) {
        $name = "HDR-Hotspot-$port"
        $rule = Get-NetFirewallRule -DisplayName $name -ErrorAction SilentlyContinue
        if ($rule) {
            Remove-NetFirewallRule -DisplayName $name -ErrorAction Stop
            $removed += $name
            Write-Status 'INFO' "已删除 $name" 'Cyan'
        }
    }
    return @($removed)
}

function Test-Tcp([string]$targetHost, [int]$port, [int]$timeoutMs = 5000) {
    $client = New-Object System.Net.Sockets.TcpClient
    try {
        $task = $client.ConnectAsync($targetHost, $port)
        if ($task.Wait($timeoutMs) -and $client.Connected) { return $true }
        return $false
    } catch {
        return $false
    } finally {
        $client.Dispose()
    }
}

function Get-HttpStatus([string]$url) {
    $curl = Get-Command curl.exe -ErrorAction SilentlyContinue
    if (-not $curl) { return $null }
    try {
        $output = & $curl.Source -sk -o NUL -w '%{http_code}' --max-time $HttpsTimeoutSeconds $url 2>$null
        $status = @($output) | Select-Object -First 1
        if ($null -eq $status) { return '000' }
        return ([string]$status).Trim()
    } catch {
        return '000'
    }
}

function Write-Evidence($payload) {
    try {
        $directory = Split-Path -Parent $EvidencePath
        if ($directory -and -not (Test-Path -LiteralPath $directory)) {
            New-Item -ItemType Directory -Force -Path $directory | Out-Null
        }
        $json = $payload | ConvertTo-Json -Depth 8
        [System.IO.File]::WriteAllText($EvidencePath, $json, (New-Object System.Text.UTF8Encoding($false)))
        Write-Status 'INFO' "证据已写入 $EvidencePath" 'Cyan'
    } catch {
        Write-Status 'WARN' "证据写入失败：$($_.Exception.Message)" 'Yellow'
    }
}

if ($Remove -and $CheckOnly) {
    Write-Status 'FAIL' '-Remove 与 -CheckOnly 不能同时使用' 'Red'
    exit 2
}

$mode = if ($Remove) { 'remove' } elseif ($CheckOnly) { 'check' } else { 'apply' }

if (-not $CheckOnly -and -not $Remove -and -not (Test-Admin)) {
    Write-Status 'FAIL' '需要管理员权限：请右键 PowerShell → 以管理员身份运行。' 'Red'
    exit 1
}
if ($Remove -and -not (Test-Admin)) {
    Write-Status 'FAIL' '删除防火墙规则需要管理员权限。' 'Red'
    exit 1
}

if (-not $EvidencePath) {
    $runtime = $env:HDR_RUNTIME
    if (-not $runtime -and (Test-Path -LiteralPath 'D:\HDR-runtime')) { $runtime = 'D:\HDR-runtime' }
    if ($runtime) {
        $EvidencePath = Join-Path $runtime ('logs\hotspot-access-{0}.json' -f $now.ToString('yyyyMMdd-HHmmss'))
    } else {
        $EvidencePath = Join-Path $root ('dist\hotspot-access-{0}.json' -f $now.ToString('yyyyMMdd-HHmmss'))
    }
}

Write-Status 'INFO' "模式：$mode；主机：$env:COMPUTERNAME；时间：$($now.ToString('s'))" 'Cyan'

if ($Remove) {
    $removed = @(Remove-HotspotRules)
    Write-Evidence ([ordered]@{
        generatedAt = $now.ToString('o')
        host = $env:COMPUTERNAME
        mode = 'remove'
        removedRules = @($removed)
        result = [ordered]@{ ok = $true; blocked = $false; failures = @() }
    })
    exit 0
}

$candidates = @(Get-PhoneHotspotCandidates)
if ($candidates.Count -gt 0) {
    Write-Status 'INFO' '本机 WLAN 候选（手机热点通常是 192.168.x 或 172.20.10.x）：' 'Cyan'
    $candidates | Format-Table InterfaceAlias, IPAddress, PrefixLength, LikelyHotspot, Reason -AutoSize | Out-String | Write-Host
} else {
    Write-Status 'WARN' '没有发现 WLAN IPv4 地址。' 'Yellow'
}

if ($Cidr) {
    try {
        $parsedCidr = Parse-Cidr $Cidr
        Write-Status 'PASS' "使用指定热点网段：$($parsedCidr.Cidr)" 'Green'
    } catch {
        $blocked = $true
        $failures.Add("Cidr 不合法：$($_.Exception.Message)")
        Write-Status 'FAIL' "Cidr 不合法：$($_.Exception.Message)" 'Red'
    }
}

if ($HostIp) {
    if (-not (Test-IPv4 $HostIp)) {
        $blocked = $true
        $failures.Add("HostIp 不是 IPv4：$HostIp")
        Write-Status 'FAIL' "HostIp 不是 IPv4：$HostIp" 'Red'
    } else {
        $address = Get-NetIPAddress -AddressFamily IPv4 -IPAddress $HostIp -ErrorAction SilentlyContinue | Select-Object -First 1
        if (-not $address) {
            $failures.Add("指定的 -HostIp 不在本机：$HostIp")
            Write-Status 'FAIL' "指定的 -HostIp 不在本机：$HostIp（先让主机 Wi-Fi 连接手机热点，或检查拼写）" 'Red'
            if (-not $CheckOnly) { $blocked = $true }
            $selected = [pscustomobject]@{
                InterfaceAlias = $InterfaceAlias
                IPAddress = $HostIp
                PrefixLength = 24
                Reason = '手动指定（地址未在本机确认）'
            }
        } else {
            $hostIpPresent = $true
            if ($InterfaceAlias -and $address.InterfaceAlias -ne $InterfaceAlias) {
                $failures.Add("HostIp $HostIp 不在接口 $InterfaceAlias 上")
                Write-Status 'FAIL' "HostIp $HostIp 不在接口 $InterfaceAlias 上" 'Red'
                if (-not $CheckOnly) { $blocked = $true }
            }
            $selected = [pscustomobject]@{
                InterfaceAlias = [string]$address.InterfaceAlias
                IPAddress = $HostIp
                PrefixLength = [int]$address.PrefixLength
                Reason = '手动指定'
            }
        }
    }
} else {
    $likely = @($candidates | Where-Object { $_.LikelyHotspot })
    if ($InterfaceAlias) {
        $likely = @($likely | Where-Object { $_.InterfaceAlias -eq $InterfaceAlias })
    }
    if ($likely.Count -eq 0) {
        $blocked = $true
        $failures.Add('未发现手机热点地址（WLAN 上的 192.168.x 或 172.16-31.x）')
        Write-Status 'BLOCKED' '未发现手机热点地址。请先让主机连接手机热点，或使用 -HostIp 指定。' 'Red'
        Write-Host '  手机开个人热点 → 主机 Wi-Fi 连上 → 测试设备也连同一个热点'
        Write-Host '  在“本机 WLAN 候选”里找 192.168.x / 172.20.10.x（不是 10.63.x）'
        Write-Host '  指定示例：-HostIp 192.168.43.100 -Cidr 192.168.43.0/24'
    } elseif ($likely.Count -eq 1) {
        $selected = $likely[0]
        $hostIpPresent = $true
        Write-Status 'PASS' "选择手机热点地址：$($selected.IPAddress)（$($selected.InterfaceAlias)）" 'Green'
    } else {
        $topScore = ($likely | Select-Object -First 1).Score
        $topRows = @($likely | Where-Object { $_.Score -eq $topScore })
        if ($topRows.Count -eq 1) {
            $selected = $topRows[0]
            $hostIpPresent = $true
            Write-Status 'PASS' "选择手机热点地址：$($selected.IPAddress)（$($selected.InterfaceAlias)）" 'Green'
        } else {
            $blocked = $true
            $failures.Add('检测到多个同优先级手机热点地址，无法自动选择')
            Write-Status 'BLOCKED' '检测到多个候选，请用 -HostIp 明确指定手机热点地址（不要选校园网 10.63.x）。' 'Red'
        }
    }
}

if ($selected) {
    if ($selected.IPAddress -match '^10\.63\.') {
        Write-Status 'WARN' "所选地址 $($selected.IPAddress) 属于校园网 10.63/16，不是手机热点；请确认 -HostIp。" 'Yellow'
    }
    if ($parsedCidr) {
        if (-not (Test-IpInCidr $selected.IPAddress $parsedCidr.Network $parsedCidr.Prefix)) {
            $blocked = $true
            $failures.Add("HostIp $($selected.IPAddress) 不在 CIDR $($parsedCidr.Cidr) 内")
            Write-Status 'FAIL' "HostIp $($selected.IPAddress) 不在 CIDR $($parsedCidr.Cidr) 内" 'Red'
        } else {
            $effectiveCidr = $parsedCidr.Cidr
        }
    } else {
        $prefix = [int]$selected.PrefixLength
        if ($prefix -lt 24 -or $prefix -gt 30) { $prefix = 24 }
        $effectiveCidr = (Parse-Cidr ("{0}/{1}" -f (Get-NetworkAddress $selected.IPAddress $prefix), $prefix)).Cidr
    }
    if ($effectiveCidr) {
        Write-Status 'INFO' "手机热点验收地址：https://$($selected.IPAddress)/login；放行网段：$effectiveCidr" 'Cyan'
    }
}

$listeners = @(Get-NetTCPConnection -State Listen -LocalPort 443 -ErrorAction SilentlyContinue)
$nonLoopback443 = @($listeners | Where-Object { $_.LocalAddress -notin @('127.0.0.1', '::1') })
$exposed = @(Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue | Where-Object {
    $_.LocalPort -in @(8080, 5001, 13316, 16379) -and $_.LocalAddress -notin @('127.0.0.1', '::1')
})

$ruleInfo = @()
foreach ($port in @(80, 443)) {
    $name = "HDR-Hotspot-$port"
    $addresses = @(Get-RuleAddresses $name)
    $ruleInfo += [ordered]@{
        name = $name
        exists = ($addresses.Count -gt 0)
        remoteAddress = @($addresses)
    }
}

$proxyInfo = @()
foreach ($name in @('HDR-Proxy-80', 'HDR-Proxy-443')) {
    $addresses = @(Get-RuleAddresses $name)
    $proxyInfo += [ordered]@{
        name = $name
        exists = ($addresses.Count -gt 0)
        remoteAddress = @($addresses)
    }
}

if (-not $CheckOnly -and -not $blocked -and $effectiveCidr) {
    try {
        Set-HotspotRule 80 $effectiveCidr | Out-Null
        Set-HotspotRule 443 $effectiveCidr | Out-Null
    } catch {
        $failures.Add("创建热点防火墙规则失败：$($_.Exception.Message)")
        Write-Status 'FAIL' "创建防火墙规则失败：$($_.Exception.Message)" 'Red'
    }
    $ruleInfo = @()
    foreach ($port in @(80, 443)) {
        $name = "HDR-Hotspot-$port"
        $addresses = @(Get-RuleAddresses $name)
        $ruleInfo += [ordered]@{
            name = $name
            exists = ($addresses.Count -gt 0)
            remoteAddress = @($addresses)
        }
    }
}

foreach ($rule in $ruleInfo) {
    if (-not $rule.exists) {
        $failures.Add("$($rule.name) 未配置")
        Write-Status 'FAIL' "$($rule.name) 未配置" 'Red'
        continue
    }
    $addresses = @($rule.remoteAddress)
    if ($addresses -contains 'Any' -or $addresses -contains '0.0.0.0/0' -or $addresses -contains '::/0') {
        $failures.Add("$($rule.name) 放开到了 Any/0.0.0.0/0")
        Write-Status 'FAIL' "$($rule.name) 放开到了 Any/0.0.0.0/0，这是禁止的" 'Red'
    } elseif (-not $effectiveCidr) {
        $failures.Add("$($rule.name) 无法核对网段：未确定热点 CIDR")
        Write-Status 'FAIL' "$($rule.name) 无法核对网段：未确定热点 CIDR" 'Red'
    } elseif (-not ($addresses -contains $effectiveCidr)) {
        $failures.Add("$($rule.name) 来源不是 $effectiveCidr")
        Write-Status 'FAIL' "$($rule.name) 来源不是 $effectiveCidr：$($addresses -join ', ')" 'Red'
    } else {
        Write-Status 'PASS' "$($rule.name) 仅放行：$($addresses -join ', ')" 'Green'
    }
}

foreach ($rule in $proxyInfo) {
    if (-not $rule.exists) {
        Write-Status 'WARN' "$($rule.name) 不存在（P0 规则应存在并限制在 10.63.0.0/16）" 'Yellow'
        continue
    }
    $addresses = @($rule.remoteAddress)
    if ($addresses -contains 'Any' -or $addresses -contains '0.0.0.0/0') {
        $failures.Add("$($rule.name) 被放开到了 Any/0.0.0.0/0")
        Write-Status 'FAIL' "$($rule.name) 被放开到了 Any/0.0.0.0/0，请恢复 10.63.0.0/16" 'Red'
    } else {
        Write-Status 'PASS' "$($rule.name) 仍限制在：$($addresses -join ', ')" 'Green'
    }
}

if ($nonLoopback443.Count -eq 0) {
    $failures.Add('443 没有监听在非回环地址（HDRNginx 未运行或只绑 127.0.0.1）')
    Write-Status 'FAIL' '443 没有监听在非回环地址，请先启动 HDRNginx' 'Red'
} else {
    Write-Status 'PASS' "443 监听：$((@($nonLoopback443 | ForEach-Object { "$($_.LocalAddress):$($_.LocalPort)" })) -join ', ')" 'Green'
}

if ($exposed.Count -gt 0) {
    $detail = (@($exposed | ForEach-Object { "$($_.LocalAddress):$($_.LocalPort)" })) -join ', '
    $failures.Add("内部端口对非回环地址监听：$detail")
    Write-Status 'FAIL' "内部端口对非回环地址监听：$detail（应仅 127.0.0.1）" 'Red'
} else {
    Write-Status 'PASS' '8080/5001/13316/16379 未对非回环地址监听' 'Green'
}

if ($selected -and $hostIpPresent -and $nonLoopback443.Count -gt 0) {
    $tcp443 = Test-Tcp $selected.IPAddress 443
    if ($tcp443) {
        Write-Status 'PASS' "TCP $($selected.IPAddress):443 可连接" 'Green'
    } else {
        $failures.Add("TCP $($selected.IPAddress):443 不可连接")
        Write-Status 'FAIL' "TCP $($selected.IPAddress):443 不可连接" 'Red'
    }

    $healthStatus = Get-HttpStatus "https://$($selected.IPAddress)/api/health"
    if ($null -eq $healthStatus) {
        Write-Status 'SKIP' '未找到 curl.exe，跳过 HTTPS 健康检查' 'DarkYellow'
    } elseif ($healthStatus -eq '200') {
        Write-Status 'PASS' 'HTTPS /api/health -> 200' 'Green'
    } else {
        $failures.Add("HTTPS /api/health 返回 $healthStatus")
        Write-Status 'FAIL' "HTTPS /api/health 返回 $healthStatus" 'Red'
    }

    $loginStatus = Get-HttpStatus "https://$($selected.IPAddress)/login"
    if ($null -eq $loginStatus) {
        Write-Status 'SKIP' '未找到 curl.exe，跳过登录页检查' 'DarkYellow'
    } elseif ($loginStatus -eq '200') {
        Write-Status 'PASS' 'HTTPS /login -> 200' 'Green'
    } else {
        $failures.Add("HTTPS /login 返回 $loginStatus")
        Write-Status 'FAIL' "HTTPS /login 返回 $loginStatus" 'Red'
    }
} elseif (-not $blocked) {
    $failures.Add('无法执行手机热点网络验收（缺少主机热点 IP 或 443 监听）')
    Write-Status 'FAIL' '无法执行手机热点网络验收（缺少主机热点 IP 或 443 监听）' 'Red'
}

$ok = ($failures.Count -eq 0 -and -not $blocked)
Write-Evidence ([ordered]@{
    generatedAt = $now.ToString('o')
    host = $env:COMPUTERNAME
    mode = $mode
    phoneHotspot = [ordered]@{
        hostIp = if ($selected) { $selected.IPAddress } else { $null }
        hostIpPresent = $hostIpPresent
        interfaceAlias = if ($selected) { $selected.InterfaceAlias } else { $null }
        cidr = $effectiveCidr
        candidates = @($candidates)
    }
    firewall = [ordered]@{
        rules = @($ruleInfo)
        proxyRules = @($proxyInfo)
    }
    listeners = @($listeners | ForEach-Object { [ordered]@{ address = $_.LocalAddress; port = $_.LocalPort; pid = $_.OwningProcess } })
    checks = [ordered]@{
        tcp443 = $tcp443
        httpsHealth = $healthStatus
        httpsLogin = $loginStatus
        nonLoopbackPorts = @($exposed | ForEach-Object { "$($_.LocalAddress):$($_.LocalPort)" })
    }
    result = [ordered]@{
        ok = $ok
        blocked = $blocked
        failures = @($failures)
    }
})

if ($blocked) {
    Write-Status 'BLOCKED' '手机热点验收未开始或未完成，请先让主机连接手机热点/确认地址，再重新运行 -CheckOnly。' 'Red'
    exit 2
}
if ($failures.Count -gt 0) {
    Write-Status 'FAIL' "验收失败 $($failures.Count) 项，不能宣称手机热点跨机已通过。" 'Red'
    exit 1
}
Write-Status 'PASS' "手机热点跨机验收通过：$($selected.IPAddress):443、HTTPS 健康与登录页均正常，防火墙仅放行 $effectiveCidr。" 'Green'
Write-Status 'INFO' "请在测试设备上（另一台手机/电脑，关闭蜂窝数据，连同一个手机热点）打开 https://$($selected.IPAddress)/login，登录并识别一次。" 'Cyan'
Write-Status 'INFO' '测试完成后运行 -Remove 撤销 HDR-Hotspot-* 规则，并关闭手机热点。' 'Cyan'
exit 0
