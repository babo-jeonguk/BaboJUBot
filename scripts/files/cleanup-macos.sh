#!/usr/bin/env bash
# prepare-macos.sh가 만든 시험 RAM 디스크를 떼고 임시 폴더를 지운다. 실패·취소 뒤에도 돈다. 하나가 실패해도 나머지를 마저 하고,
# 하나라도 실패했으면 실패로 끝난다.
set -u
failed=0
for device in "${FILES_APFSX_DEVICE:-}" "${FILES_HFS_DEVICE:-}" "${FILES_HFSX_DEVICE:-}"; do
  if [ -n "$device" ]; then
    hdiutil detach "$device" -force || {
      echo "::error::could not detach $device"
      failed=1
    }
  fi
done
rm -rf "${RUNNER_TEMP:?}/file-volumes" || failed=1
exit "$failed"
