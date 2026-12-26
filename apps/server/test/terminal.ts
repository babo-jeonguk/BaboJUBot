/**
 * 서버를 가짜 터미널(PTY)의 앞 그룹으로 띄우는 Python 프로그램. 인수는 그 그룹에 함께 띄울 Node 프로그램과 서버 명령이다. 서버의 출력은
 * 터미널이 아니라 이 프로그램의 출력으로, 함께 뜬 프로그램의 보고는 fd 3으로 온다. 종료 코드는 서버의 것이다.
 * 입력의 `ctrl-c`는 터미널에 그 글자를 치고, 그 밖(입력의 끝 포함)은 터미널을 닫는다. 신호는 커널이 그 그룹에 보낸다.
 */
export const terminalProgram = `import os, pty, sys, termios
member, server = sys.argv[1], sys.argv[2:]
out, err = os.dup(1), os.dup(2)
leader, master = pty.fork()
if leader == 0:
    if os.fork() == 0:
        os.execv(server[0], [server[0], "-e", member])
    os.close(3)
    os.dup2(out, 1)
    os.dup2(err, 2)
    os.execv(server[0], server)
for fd in (3, out, err):
    os.close(fd)
if sys.stdin.readline().strip() == "ctrl-c":
    os.write(master, termios.tcgetattr(master)[6][termios.VINTR])
else:
    os.close(master)
sys.exit(os.waitstatus_to_exitcode(os.waitpid(leader, 0)[1]) & 255)
`;
