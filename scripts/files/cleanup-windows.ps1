# 준비가 어디서 끝났든 이번 실행에 기록된 공유·디스크·설정을 정리한다.
$ErrorActionPreference = 'Stop'
$work = Join-Path $env:RUNNER_TEMP 'file-volumes'
$statePath = Join-Path $work 'state.json'
$state = @{}
$failed = $false

try {
  if (Test-Path -LiteralPath $statePath) {
    $recovery = Get-Content -LiteralPath $statePath -Raw | ConvertFrom-Json -AsHashtable -NoEnumerate
    if ($recovery -isnot [hashtable]) { throw 'Recovery state must be a JSON object' }
    $state = $recovery
  }
} catch {
  $failed = $true
  Write-Warning "Could not read recovery state: $_"
}

try {
  if ($state.share) {
    $share = Get-SmbShare | Where-Object { $_.Name -eq $state.share -and $_.Path -eq $state.sharePath }
    if ($share) {
      $share | Remove-SmbShare -Force
      Write-Host "Removed SMB share $($state.share)"
    }
  }
} catch {
  $failed = $true
  Write-Warning "Could not remove SMB share $($state.share): $_"
}

foreach ($image in @($state.ntfsImage, $state.fat32Image)) {
  try {
    if ($image -and (Test-Path -LiteralPath $image)) {
      if ((Get-DiskImage -ImagePath $image).Attached) {
        try {
          Dismount-DiskImage -ImagePath $image
        } catch {
          # 공유를 막 해제했다면 SMB 핸들이 닫힐 시간을 준다.
          Write-Warning "Retrying dismount of ${image}: $_"
          Start-Sleep -Seconds 1
          if ((Get-DiskImage -ImagePath $image).Attached) {
            Dismount-DiskImage -ImagePath $image
          }
        }
        if ((Get-DiskImage -ImagePath $image).Attached) {
          throw 'Disk image is still attached'
        }
        Write-Host "Detached $image"
      }
    }
  } catch {
    $failed = $true
    Write-Warning "Could not detach ${image}: $_"
  }
}

try {
  if ($state.Contains('originalShortNameMode')) {
    fsutil.exe 8dot3name set $state.originalShortNameMode | Write-Host
    if ($LASTEXITCODE -ne 0) { throw "fsutil 8dot3name set exited with $LASTEXITCODE" }
    Write-Host "Restored system 8.3 mode: $($state.originalShortNameMode)"
  }
} catch {
  $failed = $true
  Write-Warning "Could not restore system 8.3 mode to $($state.originalShortNameMode): $_"
}

if ($failed) {
  Write-Warning "Preserving work folder $work and recovery state $statePath after cleanup failure"
  exit 1
}

try {
  if (Test-Path -LiteralPath $work) {
    Remove-Item -LiteralPath $work -Recurse -Force
    Write-Host "Removed $work"
  }
} catch {
  Write-Warning "Could not remove ${work}: $_"
  exit 1
}
