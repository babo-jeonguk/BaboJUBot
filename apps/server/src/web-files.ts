import express from "express";

/** 빌드한 화면. 파일이 없는 경로는 화면의 주소라 `index.html`로 답한다. */
export function serveWebFiles(app: express.Express, webDistDir: string) {
  app.use(express.static(webDistDir));
  // 경로를 `root`로 넘겨야 설치 경로의 점 폴더(`.worktrees`·`~/.local`)를 숨김 파일로 보고 거절하지 않는다.
  app.get("/{*path}", (_req, res) =>
    res.sendFile("index.html", { root: webDistDir })
  );
}
