#!/bin/sh
set -e
export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
# 시작할 때 다른 코드를 끌어들이는 환경 값은 지운다.
unset LD_PRELOAD LD_LIBRARY_PATH LD_AUDIT PYTHONPATH PYTHONHOME PYTHONSTARTUP PYTHONUSERBASE \
  NODE_OPTIONS NODE_PATH BASH_ENV ENV VIRTUAL_ENV PERL5LIB PERL5OPT RUBYLIB RUBYOPT
# 함께 쓰는 HOME의 Python 사용자 패키지(usercustomize 등)를 자동으로 읽지 않는다.
export PYTHONNOUSERSITE=1
# git status 때 저장소·HOME 설정의 fsmonitor 명령이 자동으로 돌지 않게 한다.
export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.fsmonitor GIT_CONFIG_VALUE_0=false
exec /usr/local/bin/node /usr/local/lib/babojubot/relay.mjs "$@"
