#!/usr/bin/env bash
# 파일에 둔 디스크 이미지는 runner에서 가끔 수십 배 느려져(10 MiB 읽기가 30초를 넘김) 따로 붙이는 시험 볼륨은 RAM 디스크로 만든다.
# 사용자 디스크는 건드리지 않는다.
set -euo pipefail
work="${RUNNER_TEMP:?}/file-volumes"
mkdir -p "$work"

# 폴더가 놓인 볼륨의 파일 시스템 성격(personality)이 기대 패턴과 맞는지 본다. 설정 명령의 성공만 믿지 않는다.
check() {
  local dir=$1 want=$2 refuse=$3
  local device personality
  device=$(df "$dir" | tail -1 | awk '{print $1}')
  diskutil info "$device" | grep -E "Volume Name|File System Personality|Type \(Bundle\)|Owners|Mount Point|Device Location|Protocol" || true
  personality=$(diskutil info "$device" | awk -F': +' '/File System Personality/ {print $2}')
  echo "$dir on $device: $personality"
  if ! [[ $personality =~ $want ]] || { [ -n "$refuse" ] && [[ $personality =~ $refuse ]]; }; then
    echo "::error::$dir is on '$personality', expected /$want/"
    exit 1
  fi
  # 소유권이 꺼져 있으면 권한 거부 시험(C26)이 이 볼륨의 실제 권한을 보지 못한다.
  if ! diskutil info "$device" | grep -Eq "Owners: +Enabled"; then
    echo "::error::$dir has ownership disabled"
    exit 1
  fi
}

apfs="$work/apfs"
mkdir -p "$apfs"
check "$apfs" "^APFS$" ""
echo "FILES_APFS=$apfs" >> "$GITHUB_ENV"

# ram://의 수는 512-byte sector 개수다(1048576 → 512 MiB).
ram() {
  local name=$1 fs=$2 key=$3 want=$4 refuse=$5
  local device
  device=$(hdiutil attach -nobrowse -nomount ram://1048576 | awk '{print $1}')
  [ -n "$device" ] || { echo "::error::$name RAM disk was not created"; exit 1; }
  echo "${key}_DEVICE=$device" >> "$GITHUB_ENV"
  diskutil erasevolume "$fs" "$name" "$device" > /dev/null
  sudo -n diskutil enableOwnership "/Volumes/$name"
  # 소유권을 켜면 볼륨 최상위가 root 소유가 된다. 시험 폴더만 만들어 runner 사용자에게 준다.
  sudo -n mkdir -p "/Volumes/$name/files"
  sudo -n chown "$(id -u):$(id -g)" "/Volumes/$name/files"
  check "/Volumes/$name/files" "$want" "$refuse"
  echo "$key=/Volumes/$name/files" >> "$GITHUB_ENV"
}
ram BaboAPFSX "Case-sensitive APFS" FILES_APFSX "^Case-sensitive APFS$" ""
ram BaboHFS "HFS+" FILES_HFS "HFS" "Case-sensitive|APFS"
ram BaboHFSX "Case-sensitive HFS+" FILES_HFSX "Case-sensitive.*HFS" "APFS"
sw_vers
