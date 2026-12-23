// 서버보다 먼저 돌아 stdout을 닫고, 그 뒤 쓰기는 버린다: 출력은 끝났지만 서버는 계속 돈다.
process.stdout.end();
process.stdout.write = () => true;
