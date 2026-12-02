# #311 Windows CI의 ReFS 전환과 NTFS 시험 볼륨

2026-12-02 기준으로 [#311](https://github.com/babo-jeonguk/BaboJUBot/issues/311)의 실패 원인, 외부 대응 사례, Windows CI 수정·검증 범위를 정리한다. 제품의 ReFS 지원 범위는 별도 이슈에서 결정할 사항이다.

## GitHub 러너에서 바뀐 것

GitHub 러너 이미지 팀은 11월 12일, 지원되는 Windows x64·Arm64 이미지의 `D:`를 NTFS에서 ReFS로 전환한다고 공지했다. 배포 시작은 11월 30일이며 예상 기간은 2~3일이다. 목적은 ReFS/Dev Drive를 통한 빌드와 캐시 작업 성능 개선이다. 공지에는 Windows Server 2022, Windows Server 2025 with Visual Studio 2026, Windows Desktop 11 with Visual Studio 2026이 포함된다. GitHub 문서에서 `RUNNER_TEMP`는 임시 디렉터리이며 파일 시스템 형식 계약은 없다. [전환 공지](https://github.com/actions/runner-images/issues/15315) · [해당 이미지 릴리스](https://github.com/actions/runner-images/releases/tag/win25-vs2026%2F20261123.321) · [러너 환경 변수](https://docs.github.com/en/actions/reference/workflows-and-actions/variables#default-environment-variables)

BaboJUBot의 아래 세 Windows 작업 로그에는 이미지 `windows-2025-vs2026` `20261123.321.1`과 Provisioner `20261111.635`가 공통으로 찍혔다. 같은 버전 표기에서 실제 `D:` 형식이 둘 다 관측됐으므로 점진 배포와 일치한다. 로그로 개별 러너의 배포 내부 방식까지 확정할 수는 없다.

| 시각(UTC) | `D:` | `files / windows` |
| --- | --- | --- |
| 12월 1일 17:36, PR #307 | ReFS | `Prepare volumes` 실패. [작업 로그](https://github.com/babo-jeonguk/BaboJUBot/actions/runs/46704797968/job/142847992541) |
| 12월 2일 05:45, `main` | NTFS | 준비 및 NTFS·FAT32·SMB 시험 통과. [작업 로그](https://github.com/babo-jeonguk/BaboJUBot/actions/runs/46819285758/job/143248775975) |
| 12월 2일 07:31, PR #310 세 번째 시도 | ReFS | `D: is ReFS, expected NTFS`로 준비 실패. [작업 로그](https://github.com/babo-jeonguk/BaboJUBot/actions/runs/46830856319/job/143295214649) · [CI 집계](https://github.com/babo-jeonguk/BaboJUBot/actions/runs/46830856319/job/143295838077) |

수정 전(#311 조사 시점) [준비 스크립트](../../scripts/files/prepare-windows.ps1)는 `RUNNER_TEMP` 아래에 NTFS 시험 폴더와 SMB 공유의 원본 폴더를 만들었다. 첫 `Assert-FileSystem`에서 임시 볼륨이 ReFS이면 FAT32 가상 디스크를 만들기 전에 종료했다. [워크플로](../../.github/workflows/scaffold.yml)는 파일 경계 전체 검증이 선택된 실행에서 `files / windows` 결과를 `ci / test`에 반영한다. [#153 검증 기록](issue-153-file-boundary-verification.md)은 이전 NTFS·FAT32·SMB 환경과 8.3 짧은 이름을 사용하는 C34의 기준 결과를 제공한다.

## 외부 프로젝트의 대응

| 출처 | 관찰 및 적용 |
| --- | --- |
| Jujutsu | 같은 배포 기간에 `windows-2022`의 `fsutil 8dot3name set D: 0`이 실패했고 같은 PR의 재시도는 성공했다. `windows-2022`로 고정해도 이 전환을 피할 수 없다는 직접 사례다. [Jujutsu #10833](https://github.com/jj-vcs/jj/issues/10833) |
| curl | 실제 `C:`·`D:` 파일 시스템을 `Get-Volume`으로 CI 로그에 남겼다. 이 프로젝트에도 러너 임시 볼륨과 시험 볼륨을 함께 기록하는 방식을 적용할 수 있다. [curl 커밋](https://github.com/curl/curl/commit/b4f81615d091ee20d26a7c6973338b7ed47bf300) |
| librus-python-api | ReFS 전환으로 NTFS가 필요한 Windows 릴리스 검증이 실패하자 시험 임시 폴더를 `SystemDrive`로 옮겼다. 기존 볼륨을 사용하는 단기 우회 사례다. BaboJUBot에는 시험 전용 디스크가 8.3 설정과 SMB 공유의 수명을 독립적으로 관리하기에 더 적합하다. [릴리스 수정 커밋](https://github.com/krzysztofbury/librus-python-api/commit/56b331f758e4c5185d9baeef1c25cca28427d1bd) |
| Go `path/filepath` | Windows 시험에서 임시 가상 디스크를 연결하고 NTFS로 포맷한 뒤 시험 정리에서 분리한다. Go는 Hyper-V cmdlet을 사용하며 준비 실패 시 해당 시험을 건너뛸 수 있다. BaboJUBot은 디스크 수명 관리 패턴을 가져오고 기존 DiskPart와 필수 CI 판정을 적용한다. [Go 시험 코드](https://github.com/golang/go/blob/d79c350916c637de911d93af689a5e4e7ab5a5bb/src/path/filepath/path_windows_test.go#L490-L531) |
| `rust-fs-ntfs` | GitHub 호스팅 Windows CI에서 VHDX를 연결하고 NTFS로 포맷한 뒤 실제 시험을 통과하고 분리했다. Windows 호스팅 러너에서 전용 NTFS 시험 디스크를 쓸 수 있다는 실행 근거다. VHDX가 놓인 호스트 볼륨의 형식은 로그에서 확인되지 않았다. [준비 코드](https://github.com/antimatter-studios/rust-fs-ntfs/blob/8037178c84bdbe3c3d704ea92d77be9aca089b0b/test-disks/build-windows-4kn-fixture.ps1#L145-L190) · [성공한 CI 작업](https://github.com/antimatter-studios/rust-fs-ntfs/actions/runs/46653486980/job/142787928455) |

## 권고와 검증 조건

1. **NTFS 시험 환경을 매번 준비한다.** 기존 FAT32 VHDX와 같은 방식으로 동적 NTFS VHDX를 만들어 `FILES_NTFS`를 그 볼륨의 폴더로 보내고, 같은 볼륨의 별도 폴더를 SMB loopback으로 공유한다. `RUNNER_TEMP`는 VHDX와 DiskPart 스크립트 파일을 저장하는 용도로 쓴다. Microsoft는 ReFS에서 VHDX를 사용한 사례를 문서화한다. GitHub의 ReFS 러너에서 이 조합이 실제로 작동하는지는 CI로 확인한다. [ReFS 개요](https://learn.microsoft.com/en-us/windows-server/storage/refs/refs-overview#supported-deployments) · [Windows 가상 디스크 관리](https://learn.microsoft.com/en-us/windows-server/storage/disk-management/manage-virtual-hard-disks)
2. **실제 형식과 8.3 동작을 확인한다.** `Assert-FileSystem`으로 NTFS·FAT32·SMB 공유 원본을 확인하고, 러너 임시 볼륨 형식은 진단용으로 기록한다. ReFS는 8.3 짧은 이름을 공식 지원하지 않으므로 검사를 완화하면 기존 C34의 의미가 달라진다. NTFS 볼륨별 설정에는 시스템 기본 모드 `2`가 필요하다. 현재 모드를 조회해 필요한 경우에만 처리하고, 시스템 설정을 바꿨다면 정리에서 복구한다. `fsutil` 종료 상태와 새 파일의 짧은 이름 생성을 확인한다. [ReFS와 NTFS 기능 비교](https://learn.microsoft.com/en-us/windows-server/storage/refs/refs-overview#features-unavailable-on-refs) · [`fsutil 8dot3name`](https://learn.microsoft.com/en-us/windows-server/administration/windows-commands/fsutil-8dot3name#parameters)
3. **준비와 정리에서 이번 작업이 만든 디스크를 식별한다.** 두 디스크의 준비 명령을 한 DiskPart 스크립트로 묶으면 별도 스크립트 사이에 Microsoft가 요구하는 15초 간격을 피할 수 있다. 준비 직후 실패에서 정리로 넘어가는 경우에도 이 간격을 고려한다. 초기 준비가 중간에 실패했을 때도 가능한 정리는 모두 시도한다. SMB 공유를 해제하고 각 VHDX를 해당 파일 경로로 식별해 분리한 뒤 파일을 삭제한다. 준비 실패와 정리 실패 원인을 로그에 남긴다. [DiskPart 스크립트 실행 지침](https://learn.microsoft.com/en-us/windows-server/administration/windows-commands/diskpart-scripts-and-examples#remarks) · [기존 정리 스크립트](../../scripts/files/cleanup-windows.ps1)
4. **두 Windows CI 경로를 확인한다.** ReFS 러너의 전체 검증에서 임시 볼륨은 ReFS, 시험 볼륨은 NTFS·FAT32, SMB 공유의 원본은 해당 NTFS임을 로그에 남긴다. 세 보고서와 C34, 정리, `ci / test`까지 확인한다. 파일 경계 전체 검증이 선택되지 않을 때는 `runtime on windows-latest`가 같은 시험을 별도로 실행한다. 이 경로는 `BABOJUBOT_FILES_TMPDIR`를 지정하지 않아 Node의 `os.tmpdir()`를 사용한다. 이 경로에서도 실제 임시 폴더의 형식과 C34 결과를 확인하고, 필요한 경우 그 시험 단계만 같은 NTFS 준비를 재사용한다. [워크플로](../../.github/workflows/scaffold.yml) · [시험 임시 폴더](../../apps/server/test/files-volume.ts) · [8.3 시험](../../apps/server/test/workspace-cases.test.ts)

러너를 재배정받는 재시도는 배포 중 일시적으로 통과할 수 있다. `windows-2022` 고정도 적용 대상이므로 지속적인 해결책이 될 수 없다. `SystemDrive`로 옮기는 우회는 그 볼륨의 NTFS 형식과 8.3 동작을 확인해야 한다. 전용 VHDX가 기존 시험 계약을 가장 직접적으로 보존한다.

이번 조사에서는 기존 Actions 로그와 상류 공지·코드를 확인했다. 조사 시점에 미검증이던 ReFS 호스트 위 두 VHDX 동시 연결과 일반 Windows CI 경로는 [PR #312](https://github.com/babo-jeonguk/BaboJUBot/pull/312)에서 구현·검증했다.

## 적용 결과 (PR #312)

- **전용 볼륨 준비·정리:** [준비 스크립트](../../scripts/files/prepare-windows.ps1)는 단일 DiskPart 호출로 동적 NTFS·FAT32 VHDX를 만들고 `FILES_NTFS`와 SMB 공유 원본을 같은 NTFS VHDX에 두며, `RUNNER_TEMP`에는 이미지·DiskPart 스크립트·복구 기록(`state.json`)을 보관한다. [정리 스크립트](../../scripts/files/cleanup-windows.ps1)는 `state.json` 기준으로 공유 해제·Storage cmdlet(`Get-DiskImage`/`Dismount-DiskImage`) 분리·임시 변경한 시스템 8.3 모드 복원을 각각 독립 시도하며, 선행 정리가 모두 성공한 경우에만 작업 폴더를 삭제하고 실패하면 복구 기록을 보존한 채 종료 코드 1로 끝낸다.
- **ReFS 러너 검증:** `RUNNER_TEMP`가 ReFS(`D:`)인 GitHub 호스팅 러너에서 전용 NTFS·FAT32·SMB 3.1.1 준비, 세 볼륨 보고서와 C34, 정상 정리, `ci / test` 통과를 확인했다. [Windows 작업](https://github.com/babo-jeonguk/BaboJUBot/actions/runs/46873107328/job/143437492373) · [CI 집계](https://github.com/babo-jeonguk/BaboJUBot/actions/runs/46873107328/job/143441121382)
- **일반 Windows 경로·실패 주입:** `files=false` 일반 경로에서 `D:`는 ReFS였으나 Node의 `os.tmpdir()`는 `C:`(NTFS)였고 `BABOJUBOT_REQUIRE_WINDOWS_SHORT_NAMES=1` 아래 C34가 통과해 전용 VHDX를 추가하지 않았다. 준비 실패와 정리 실패 주입에서도 자원 정리와 복구 기록 보존을 확인했다. [일반 Windows 경로](https://github.com/babo-jeonguk/BaboJUBot/actions/runs/46873289793/job/143433064962) · [실패 주입](https://github.com/babo-jeonguk/BaboJUBot/actions/runs/46873118751)
