<#
.SYNOPSIS
  数据集版本图片体检（只读）：列出每个版本“声明样本数 / TRAIN 行数 / 磁盘上存在的原图数”，
  一眼看清哪些版本可以训练、哪些已经丢了原图。

.DESCRIPTION
  不改任何数据。输出 Markdown 表格到 docs/evidence/，标准输出同时打印一遍。

.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File scripts\audit-dataset-images.ps1
#>
[CmdletBinding()]
param(
    [string]$Database = 'hdr_w2_it_live',
    [string]$OutFile = 'docs/evidence/2026-11-28-dataset-image-audit.md'
)

$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path -Parent $PSScriptRoot
$mysql = 'D:/Temp/hdr-w2-mysql-runtime/mysql-8.0.40-winx64/bin/mysql.exe'
$defaults = 'D:/Temp/hdr-w2-mysql-state-20261103/root.cnf'
if (-not (Test-Path -LiteralPath $mysql)) { throw "找不到 mysql.exe：$mysql" }

function Invoke-Query([string]$sql) {
    $tmp = Join-Path ([System.IO.Path]::GetTempPath()) ("hdr-audit-" + [guid]::NewGuid().ToString('N') + ".tsv")
    try {
        & $mysql "--defaults-file=$defaults" --protocol=TCP --default-character-set=utf8mb4 -N -B $Database -e $sql 2>$null |
            Out-File -FilePath $tmp -Encoding utf8
        return @(Get-Content -LiteralPath $tmp -Encoding UTF8 | Where-Object { $_.Trim() })
    } finally {
        Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue
    }
}

# 版本表与样本表分开查，靠列聚而不是靠分隔符拼串（MySQL 的 \t \n 是真字符，容易踩坑）。
$versionLines = Invoke-Query @'
SELECT v.id, v.dataset_id, v.version, v.status, v.sample_count FROM t_v2_dataset_version v ORDER BY v.id;
'@
$sampleLines = Invoke-Query @'
SELECT v.id, IFNULL(ds.sample_id, 0), IFNULL(c.artifact_path, '')
FROM t_v2_dataset_version v
LEFT JOIN t_v2_dataset_sample ds ON ds.version_id = v.id AND ds.split = 'TRAIN'
LEFT JOIN t_collected_sample c ON c.id = ds.sample_id
ORDER BY v.id, ds.id;
'@

$root = Join-Path $repoRoot 'collected-samples'
$stats = @{}
foreach ($line in $sampleLines) {
    $parts = $line -split "`t", 3
    if ($parts.Count -lt 3) { continue }
    $vid = $parts[0]; $sampleId = $parts[1]; $relative = $parts[2]
    if (-not $stats.ContainsKey($vid)) {
        $stats[$vid] = [pscustomobject]@{ Rows = 0; Orphan = 0; Readable = 0 }
    }
    $entry = $stats[$vid]
    $entry.Rows++
    if ($sampleId -eq '0') { $entry.Orphan++; continue }
    if (-not $relative) { continue }
    $absolute = Join-Path $root ($relative -replace '/', '\')
    if (Test-Path -LiteralPath $absolute -PathType Leaf) { $entry.Readable++ }
}

$rows = @()
foreach ($line in $versionLines) {
    $parts = $line -split "`t", 5
    if ($parts.Count -lt 5) { continue }
    $vid = $parts[0]
    $entry = if ($stats.ContainsKey($vid)) { $stats[$vid] } else { [pscustomobject]@{ Rows = 0; Orphan = 0; Readable = 0 } }
    # 导出目录是训练真正读的地方：原图被删后，历史导出的硬链接副本仍能让训练跑起来。
    $exportDir = Join-Path (Join-Path $repoRoot 'training-data') ("v" + $vid)
    $exportCount = 0
    if (Test-Path -LiteralPath $exportDir) {
        $exportCount = @(Get-ChildItem -LiteralPath $exportDir -File -Filter '*.png' -ErrorAction SilentlyContinue).Count
    }
    $verdict = if ($entry.Readable -gt 0) { '可训练（原图在）' }
               elseif ($exportCount -gt 0) { '可训练（仅导出缓存）' }
               else { '全部缺图' }
    $rows += [pscustomobject]@{
        版本ID = $vid; 数据集 = $parts[1]; 版本 = $parts[2]; 状态 = $parts[3]
        声明样本数 = [int]$parts[4]; TRAIN行数 = $entry.Rows; 孤立行 = $entry.Orphan
        可读原图 = $entry.Readable; 导出缓存 = $exportCount; 判定 = $verdict
    }
}

$rows | Format-Table -AutoSize | Out-String -Width 200

$markdown = @()
$markdown += '# 数据集版本图片体检（只读）'
$markdown += ''
$markdown += "- 生成时间：$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')"
$markdown += "- 口径：``t_v2_dataset_sample`` 里 split='TRAIN' 的行数，与 ``collected-samples`` 下对应 artifact 文件是否存在逐条比对"
$markdown += "- 判定：``可训练（原图在）`` 原图齐全；``可训练（仅导出缓存）`` 原图已丢、但 training-data 里的历史导出副本还在（能跑，删缓存就没了）；``全部缺图`` 提交即 400"
$markdown += ''
$markdown += '| 版本ID | 数据集 | 版本 | 状态 | 声明样本数 | TRAIN行数 | 孤立行 | 可读原图 | 导出缓存 | 判定 |'
$markdown += '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |'
foreach ($row in $rows) {
    $markdown += "| $($row.版本ID) | $($row.数据集) | $($row.版本) | $($row.状态) | $($row.声明样本数) | $($row.TRAIN行数) | $($row.孤立行) | $($row.可读原图) | $($row.导出缓存) | $($row.判定) |"
}

$target = Join-Path $repoRoot $OutFile
$dir = Split-Path -Parent $target
if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
$markdown | Set-Content -LiteralPath $target -Encoding UTF8
Write-Host ""
Write-Host "已写入：$target"
