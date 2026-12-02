# Windows 파일 경계 시험용 NTFS·FAT32 가상 디스크와 NTFS 위의 SMB loopback 공유를 준비한다.
# RUNNER_TEMP에는 디스크 이미지와 복구 기록을 둔다. 정리는 cleanup-windows.ps1이 맡는다.
$ErrorActionPreference = 'Stop'
$work = Join-Path $env:RUNNER_TEMP 'file-volumes'
$statePath = Join-Path $work 'state.json'
$state = @{}

function Save-State {
  # 정리 단계는 직전 기록이나 새 기록 전체를 읽는다.
  $pending = "$statePath.tmp"
  $state | ConvertTo-Json | Set-Content -LiteralPath $pending -Encoding utf8
  [System.IO.File]::Move($pending, $statePath, $true)
}

function Invoke-Native([string]$Command, [string[]]$Arguments) {
  & $Command @Arguments | Write-Host
  if ($LASTEXITCODE -ne 0) {
    throw "$Command $($Arguments -join ' ') exited with $LASTEXITCODE"
  }
}

function Assert-FileSystem([string]$Letter, [string]$Expected, [string]$Subject) {
  $volume = Get-Volume -DriveLetter $Letter
  Write-Host "$Subject on ${Letter}: is $($volume.FileSystemType)"
  if ($volume.FileSystemType -ne $Expected) {
    throw "${Letter}: is $($volume.FileSystemType), expected $Expected ($Subject)"
  }
}

$runnerLetter = (Get-Item -LiteralPath $env:RUNNER_TEMP).PSDrive.Name
$runnerVolume = Get-Volume -DriveLetter $runnerLetter
Write-Host "RUNNER_TEMP ($env:RUNNER_TEMP) on ${runnerLetter}: is $($runnerVolume.FileSystemType)"

$used = @(Get-PSDrive -PSProvider FileSystem | ForEach-Object Name)
$used += Get-Volume | ForEach-Object DriveLetter
$used += [System.Environment]::GetLogicalDrives() | ForEach-Object { $_.Substring(0, 1) }
$free = [char[]]'ZYXWVUTSRQPONMLKJIHGFED' | Where-Object { [string]$_ -notin $used } | Select-Object -First 2
if ($free.Count -ne 2) { throw "Two free drive letters are required, found $($free.Count)" }
$ntfsLetter, $fat32Letter = $free

New-Item -ItemType Directory -Path $work | Out-Null
$ntfsImage = Join-Path $work 'ntfs.vhdx'
$fat32Image = Join-Path $work 'fat32.vhdx'
$diskpartScript = Join-Path $work 'prepare.txt'
# DiskPart는 연속 스크립트 사이에 15초를 요구하므로 두 디스크를 한 호출에서 준비한다.
@"
create vdisk file="$ntfsImage" maximum=1024 type=expandable
select vdisk file="$ntfsImage"
attach vdisk
create partition primary
format fs=ntfs quick label=BABONTFS
assign letter=$ntfsLetter
create vdisk file="$fat32Image" maximum=1024 type=expandable
select vdisk file="$fat32Image"
attach vdisk
create partition primary
format fs=fat32 quick label=BABOFAT
assign letter=$fat32Letter
"@ | Set-Content -LiteralPath $diskpartScript -Encoding ascii
$state.ntfsImage = $ntfsImage
$state.fat32Image = $fat32Image
Save-State
Invoke-Native 'diskpart.exe' @('/s', $diskpartScript)
Assert-FileSystem $ntfsLetter 'NTFS' 'NTFS test volume'
Assert-FileSystem $fat32Letter 'FAT32' 'FAT32 test volume'

$registry = 'HKLM:\SYSTEM\CurrentControlSet\Control\FileSystem'
$shortNameMode = Get-ItemPropertyValue -LiteralPath $registry -Name 'NtfsDisable8dot3NameCreation'
Write-Host "System 8.3 mode: $shortNameMode"
if ($shortNameMode -ne 2) {
  $state.originalShortNameMode = $shortNameMode
  Save-State
  Invoke-Native 'fsutil.exe' @('8dot3name', 'set', '2')
}
Invoke-Native 'fsutil.exe' @('8dot3name', 'set', "${ntfsLetter}:", '0')
Invoke-Native 'fsutil.exe' @('8dot3name', 'query', "${ntfsLetter}:")
Invoke-Native 'fsutil.exe' @('behavior', 'query', 'SymlinkEvaluation')

$probeFile = "${ntfsLetter}:\long file name.txt"
$probeFolder = "${ntfsLetter}:\long folder name"
try {
  New-Item -ItemType File -Path $probeFile | Out-Null
  New-Item -ItemType Directory -Path $probeFolder | Out-Null
  $fso = New-Object -ComObject Scripting.FileSystemObject
  $shortFile = $fso.GetFile($probeFile).ShortName
  $shortFolder = $fso.GetFolder($probeFolder).ShortName
  if ($shortFile -notlike '*~*' -or $shortFolder -notlike '*~*') {
    throw "NTFS test volume ${ntfsLetter}: did not create 8.3 names (file: '$shortFile', folder: '$shortFolder')"
  }
  Write-Host "NTFS 8.3 probe: $shortFile, $shortFolder"
} finally {
  foreach ($probe in @($probeFile, $probeFolder)) {
    if (Test-Path -LiteralPath $probe) { Remove-Item -LiteralPath $probe -Force }
  }
}

$ntfs = "${ntfsLetter}:\files"
$fat32 = "${fat32Letter}:\files"
$smb = "${ntfsLetter}:\smb"
New-Item -ItemType Directory -Path $ntfs, $fat32, $smb | Out-Null
Assert-FileSystem ((Get-Item -LiteralPath $smb).PSDrive.Name) 'NTFS' "SMB share source ($smb)"

$share = 'babojubot-files'
if (Get-SmbShare | Where-Object Name -eq $share) {
  throw "SMB share $share already exists"
}
$state.share = $share
$state.sharePath = $smb
Save-State
New-SmbShare -Name $share -Path $smb -FullAccess 'Everyone' | Format-List Name, Path, ShareType, ShareState | Out-String | Write-Host
$unc = "\\localhost\$share\files"
New-Item -ItemType Directory -Path $unc | Out-Null
$connection = Get-SmbConnection -ServerName localhost |
  Where-Object ShareName -eq $share | Select-Object -First 1
if (-not $connection.Dialect) { throw "No SMB dialect for localhost share $share" }
$connection | Format-List ServerName, ShareName, Dialect | Out-String | Write-Host

@(
  "FILES_NTFS=$ntfs"
  "FILES_FAT32=$fat32"
  "FILES_SMB=$unc"
  "FILES_SMB_DIALECT=$($connection.Dialect)"
) | Out-File -LiteralPath $env:GITHUB_ENV -Append -Encoding utf8
