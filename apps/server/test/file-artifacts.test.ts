import { writeFile, rm, symlink, mkdir, stat, link } from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import {
  artifactSchema,
  runSummaryListSchema,
  type RunRequest,
} from "@babojubot/contracts";
import { testFolders } from "@babojubot/process/testing";
import { removeFolder } from "@babojubot/process/remove-folder";
import {
  calls,
  idle,
  researchingSteps,
  scriptedAgents,
  serverHelpers,
} from "./scenarios.ts";
import {
  eventuallyMs,
  ownedStep,
  serveTest,
  serveTestMs,
  serverStopMs,
  serverTestMs,
  workspaceFolderMs,
} from "./support.ts";

/** 이 파일의 시험 자원(DB·작업 폴더·서버) 소유자. 시험마다 정리한다. */
const owner = testFolders();

it(
  "passes organization and personal folders, freezes files, replays across HTTP/MCP after deletion, and refuses escaping paths",
  async () => {
    const agents = scriptedAgents();
    const t = await serveTest(owner, { runtime: agents.runtime });
    const { researching, say, tasksOf } = serverHelpers(() => t);
    const org = await researching(agents, "파일 조직");
    agents.queue(org.workers[0]!.id, idle);
    agents.queue(
      org.lead.id,
      calls({
        tool: "create_task",
        input: { title: "파일 검증", assigneeAgentId: org.workers[0]!.id },
      })
    );
    await say(org.id, "작업 만들기");
    await t.drain();
    const task = (await tasksOf(org.id))[0]!;
    const gate = owner.gate();
    let request!: RunRequest;
    agents.queue(org.lead.id, (r) => {
      request = r;
      return { steps: [{ do: "hold", until: gate.wait }] };
    });
    await say(org.id, "등록");
    await gate.arrived(eventuallyMs, "the run did not reach its hold");
    const workspace = request.workspace!;
    expect(workspace.cwd).toBe(workspace.organization);
    expect(workspace.personal).toContain(org.lead.id);
    expect(workspace.peers?.map((p) => p.agentId).sort()).toEqual(
      org.workers.map((a) => a.id).sort()
    );
    expect((await stat(workspace.personal!)).isDirectory()).toBe(true);
    for (const peer of workspace.peers!)
      expect((await stat(peer.path)).isDirectory()).toBe(true);
    await writeFile(path.join(workspace.cwd, "보고서.md"), "# 등록 원문\n근거");
    const input = { taskId: task.id, title: "실험 보고서", path: "보고서.md" };
    const headers = {
      authorization: `Bearer ${request.access.token}`,
      "idempotency-key": "file-one",
    };
    const malicious = JSON.parse(
      JSON.stringify(input).slice(0, -1) + ',"__proto__":{"extra":"value"}}'
    );
    const malformedHttp = await t.tool(
      request.access.token,
      "POST",
      "/artifacts",
      malicious
    );
    const malformedMcp = await t.request(
      "POST",
      "/api/tools/mcp",
      {
        jsonrpc: "2.0",
        id: 8,
        method: "tools/call",
        params: { name: "record_artifact", arguments: malicious },
      },
      headers
    );
    expect(malformedHttp.status).toBe(422);
    expect(malformedMcp.body.result.structuredContent).toEqual(
      malformedHttp.body
    );
    const registered = await t.request(
      "POST",
      "/api/tools/artifacts",
      input,
      headers
    );
    expect(registered.status).toBe(201);
    expect(registered.body.content).toBe("# 등록 원문\n근거");
    expect(registered.body.file).toMatchObject({
      name: "보고서.md",
      path: "보고서.md",
      mediaType: "text/markdown",
    });
    await writeFile(path.join(workspace.cwd, "보고서.md"), "변경");
    const saved = await t.request(
      "GET",
      `/api/organizations/${org.id}/artifacts/${registered.body.id}`
    );
    expect(saved.body.content).toBe("# 등록 원문\n근거");
    await rm(path.join(workspace.cwd, "보고서.md"));
    const replay = await t.request(
      "POST",
      "/api/tools/mcp",
      {
        jsonrpc: "2.0",
        id: 7,
        method: "tools/call",
        params: { name: "record_artifact", arguments: input },
      },
      headers
    );
    expect(replay.body.result.structuredContent).toEqual(registered.body);
    // 반대 방향: MCP로 등록하고 원본을 지운 뒤 HTTP로 다시 부르면 같은 최초 결과다.
    await writeFile(path.join(workspace.cwd, "mcp.md"), "# MCP 원문");
    const mcpInput = { ...input, title: "MCP 보고서", path: "mcp.md" };
    const mcpHeaders = { ...headers, "idempotency-key": "file-mcp" };
    const viaMcp = await t.request(
      "POST",
      "/api/tools/mcp",
      {
        jsonrpc: "2.0",
        id: 10,
        method: "tools/call",
        params: { name: "record_artifact", arguments: mcpInput },
      },
      mcpHeaders
    );
    expect(viaMcp.body.result.structuredContent).toMatchObject({
      title: "MCP 보고서",
      content: "# MCP 원문",
    });
    await rm(path.join(workspace.cwd, "mcp.md"));
    const viaHttp = await t.request(
      "POST",
      "/api/tools/artifacts",
      mcpInput,
      mcpHeaders
    );
    expect(viaHttp.status).toBe(201);
    expect(viaHttp.body).toEqual(viaMcp.body.result.structuredContent);
    const other = await t.request(
      "POST",
      "/api/tools/artifacts",
      { ...input, title: "다른 입력" },
      headers
    );
    expect(other.body.error.code).toBe("idempotency_conflict");
    await writeFile(path.join(t.dataDir, "outside.txt"), "외부 자료");
    await symlink(
      path.join(t.dataDir, "outside.txt"),
      path.join(workspace.cwd, "link.txt")
    );
    await mkdir(path.join(workspace.cwd, "directory"));
    // #124: 거부 응답만 보고 에이전트가 원인을 가른다. 이유마다 코드가 다르고 고칠 방법을 담은 문장이 붙는다.
    // 거부는 서로 독립이라(어느 것도 상태를 바꾸지 않는다) 소유한 요청을 함께 보내고 한 단계로 기다린다. 답마다 경로를 붙여 비교한다.
    const refusals = [
      // 작업 폴더(shared)에서 세 칸 올라가면 데이터 폴더의 outside.txt다.
      ["../../../outside.txt", "path_outside_folder"],
      // 작업 폴더 밖은 거기 무엇이 있든 같은 응답이다(PR #131 리뷰 S1).
      ["../outside.txt", "path_outside_folder"],
      [path.join(t.dataDir, "missing.txt"), "path_outside_folder"],
      [path.join(t.dataDir, "outside.txt"), "path_outside_folder"],
      ["missing.txt", "file_not_found"],
      ["shared/보고서.md", "file_not_found"],
      ["link.txt", "path_outside_folder"],
      ["directory", "not_regular_file"],
    ] as const;
    const refused = await Promise.all(
      refusals.map(async ([invalid]) => {
        const result = await t.tool(
          request.access.token,
          "POST",
          "/artifacts",
          { ...input, path: invalid }
        );
        return [invalid, result.status, result.body.error];
      })
    );
    expect(refused).toEqual(
      refusals.map(([invalid, code]) => [
        invalid,
        422,
        { code, message: expect.any(String) },
      ])
    );
    // MCP도 같은 거부를 같은 모양으로 돌려준다.
    const refusedMcp = await t.request(
      "POST",
      "/api/tools/mcp",
      {
        jsonrpc: "2.0",
        id: 9,
        method: "tools/call",
        params: {
          name: "record_artifact",
          arguments: { ...input, path: "missing.txt" },
        },
      },
      { authorization: `Bearer ${request.access.token}` }
    );
    const refusedHttp = await t.tool(
      request.access.token,
      "POST",
      "/artifacts",
      {
        ...input,
        path: "missing.txt",
      }
    );
    expect(refusedMcp.body.result.isError).toBe(true);
    // 코드와 안내 문장이 두 전송에서 같다(PR #131 리뷰 R1).
    expect(refusedMcp.body.result.structuredContent).toEqual(refusedHttp.body);
    expect(refusedHttp.body.error).toEqual({
      code: "file_not_found",
      message: expect.stringContaining("working directory"),
    });
    // NUL이 든 경로는 파일 시스템에 닿기 전에 입력 계약에서 거부한다.
    expect(
      (
        await t.tool(request.access.token, "POST", "/artifacts", {
          ...input,
          path: "a\u0000b.txt",
        })
      ).body.error.code
    ).toBe("invalid_input");
    // 작업 폴더 안을 가리키는 절대 경로는 받고, 원래 경로는 작업 폴더 기준으로 남긴다.
    await writeFile(path.join(workspace.cwd, "절대.md"), "절대 경로 본문");
    const absolute = await t.tool(request.access.token, "POST", "/artifacts", {
      ...input,
      path: path.join(workspace.cwd, "절대.md"),
    });
    expect(absolute.status).toBe(201);
    expect(absolute.body).toMatchObject({
      content: "절대 경로 본문",
      file: { name: "절대.md", path: "절대.md" },
    });
    await writeFile(
      path.join(workspace.cwd, "data.bin"),
      Buffer.from([0, 255, 1])
    );
    await link(
      path.join(t.dataDir, "outside.txt"),
      path.join(workspace.cwd, "hardlink.txt")
    );
    const hardlink = await t.tool(request.access.token, "POST", "/artifacts", {
      ...input,
      path: "hardlink.txt",
    });
    expect(hardlink.status).toBe(422);
    expect(hardlink.body.error.code).toBe("hard_link_refused");
    await writeFile(path.join(workspace.cwd, "empty.txt"), "");
    const empty = await t.tool(request.access.token, "POST", "/artifacts", {
      ...input,
      path: "empty.txt",
    });
    expect(empty.body).toMatchObject({
      format: "text",
      content: "",
      file: { size: 0 },
    });
    const binary = await t.tool(request.access.token, "POST", "/artifacts", {
      ...input,
      path: "data.bin",
    });
    expect(binary.body).toMatchObject({
      format: "binary",
      content: "",
      file: { size: 3 },
    });
    const submitted = await t.tool(request.access.token, "POST", "/results", {
      summary: "검증 완료",
      artifactIds: [registered.body.id],
    });
    expect(submitted.status).toBe(201);
    gate.open();
    await t.drain();
    await t.stopServer();
    // 작업 폴더 하나를 지우는 폴더 단계다. 실제 지우기를 소유자가 얻고 같은 시한(`workspaceFolderMs`)으로 기다린다: 넘겨도 정리가 그
    // 끝을 확인한 뒤에만 폴더를 지운다.
    await ownedStep(
      owner,
      "the work folder being removed",
      () => removeFolder(path.dirname(workspace.cwd)),
      workspaceFolderMs
    );
    const restarted = await serveTest(owner, {
      db: t.db,
      dataDir: t.dataDir,
      runtime: agents.runtime,
    });
    const preserved = await restarted.request(
      "GET",
      `/api/organizations/${org.id}/artifacts/${registered.body.id}`
    );
    expect(artifactSchema.parse(preserved.body).content).toBe(
      "# 등록 원문\n근거"
    );
    let nextRequest!: RunRequest;
    agents.queue(org.lead.id, (r) => {
      nextRequest = r;
      return idle;
    });
    const message = await restarted.request(
      "POST",
      `/api/organizations/${org.id}/messages`,
      { body: "폴더 다시 준비" }
    );
    expect(message.status).toBe(201);
    await restarted.drain();
    expect((await stat(nextRequest.workspace!.cwd)).isDirectory()).toBe(true);
    expect((await stat(nextRequest.workspace!.personal!)).isDirectory()).toBe(
      true
    );
  },
  // 거부 여덟은 함께 기다리는 한 단계다.
  serverTestMs(researchingSteps + 26) +
    serverStopMs +
    workspaceFolderMs +
    serveTestMs
);

it(
  "starts and serves other organizations when one organization's folder path is broken, and repairs it on that organization's next run",
  async () => {
    const agents = scriptedAgents();
    const t = await serveTest(owner, { runtime: agents.runtime });
    const { researching } = serverHelpers(() => t);
    const broken = await researching(agents, "고장 조직");
    const healthy = await researching(agents, "정상 조직");
    await t.stopServer();

    const brokenShared = path.join(
      t.dataDir,
      "organizations",
      broken.id,
      "shared"
    );
    // 폴더 하나를 지우는 폴더 단계다(실제 지우기를 소유자가 얻고 같은 시한으로 기다린다).
    await ownedStep(
      owner,
      "the shared folder being removed",
      () => removeFolder(brokenShared),
      workspaceFolderMs
    );
    await writeFile(brokenShared, "폴더 자리에 놓인 파일");

    const restarted = await serveTest(owner, {
      db: t.db,
      dataDir: t.dataDir,
      runtime: agents.runtime,
    });
    const say = async (orgId: string, body: string) => {
      const res = await restarted.request(
        "POST",
        `/api/organizations/${orgId}/messages`,
        { body }
      );
      expect(res.status).toBe(201);
    };
    const runsOf = async (orgId: string) =>
      runSummaryListSchema.parse(
        (await restarted.request("GET", `/api/organizations/${orgId}/runs`))
          .body
      );
    let healthyRequest!: RunRequest;
    agents.queue(healthy.lead.id, (r) => {
      healthyRequest = r;
      return idle;
    });
    await say(healthy.id, "정상 조직 실행");
    await restarted.drain();
    expect((await stat(healthyRequest.workspace!.cwd)).isDirectory()).toBe(
      true
    );

    await say(broken.id, "고장 조직 실행");
    await restarted.drain();
    expect((await runsOf(broken.id))[0]?.status).toBe("failed");

    await rm(brokenShared);
    let repairedRequest!: RunRequest;
    agents.queue(broken.lead.id, (r) => {
      repairedRequest = r;
      return idle;
    });
    await say(broken.id, "경로를 고친 뒤 실행");
    await restarted.drain();
    expect((await stat(repairedRequest.workspace!.cwd)).isDirectory()).toBe(
      true
    );
  },
  serverTestMs(2 * researchingSteps + 7) +
    serverStopMs +
    workspaceFolderMs +
    serveTestMs
);
