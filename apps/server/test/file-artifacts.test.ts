import { realClock } from "@babojubot/process";
import { writeFile, rm, symlink, mkdir, stat, link } from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import {
  artifactSchema,
  runSummaryListSchema,
  type RunRequest,
  conversationMessageSchema,
  orgToolErrorSchema,
  orgTools,
} from "@babojubot/contracts";
import { toolRefusalReplySchema, toolReplySchema } from "./mcp-replies.ts";
import { only, present, answered } from "@babojubot/contracts/testing";
import { testFolders } from "@babojubot/process/testing";
import { removeFolder } from "@babojubot/process/remove-folder";
import { calls, idle, scriptedAgents, serverHelpers } from "./scenarios.ts";
import { allOwned, serveTest } from "./support.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 시험 폴더의 파일과 링크를 준비하거나 지우기까지. */
    FILE_ARTIFACTS_PREPARE: Record<string, never>;
    /** 시험 폴더가 실제 폴더인지 읽어 확인하기까지. */
    FILE_ARTIFACTS_READ_CHECK: Record<string, never>;
    /** 실행 시도가 시험의 붙잡기(gate)에 닿기까지. */
    FILE_ARTIFACTS_GATE_ARRIVED: Record<string, never>;
  }
}

const owner = testFolders({ tier: "process" });

/** 한 번 온 실행 요청이 준 작업 폴더. */
const cwdOf = (requests: readonly RunRequest[]) =>
  present(
    only(requests, "the request").workspace,
    "the workspace of the request"
  ).cwd;

it("passes organization and personal folders, freezes files, replays across HTTP/MCP after deletion, and refuses escaping paths", async () => {
  const agents = scriptedAgents();
  const t = await serveTest(owner, { runtime: agents.runtime });
  const { researching, say, onlyTask } = serverHelpers(() => t);
  const org = await researching(agents, "파일 조직");
  agents.queue(org.workers[0].id, idle);
  agents.queue(
    org.lead.id,
    calls({
      tool: "create_task",
      input: { title: "파일 검증", assigneeAgentId: org.workers[0].id },
    })
  );
  await say(org.id, "작업 만들기");
  await t.drain();
  const task = await onlyTask(org.id);
  const gate = owner.gate();
  const requests: RunRequest[] = [];
  agents.queue(org.lead.id, (r) => {
    requests.push(r);
    return { steps: [{ do: "hold", until: gate.wait }] };
  });
  await say(org.id, "등록");
  await owner.wait(gate.arrived, "FILE_ARTIFACTS_GATE_ARRIVED");
  const request = only(requests, "the held request");
  const workspace = present(request.workspace, "the workspace of the request");
  expect(workspace.cwd).toBe(workspace.organization);
  expect(workspace.personal).toContain(org.lead.id);
  expect(workspace.peers?.map((p) => p.agentId).sort()).toEqual(
    org.workers.map((a) => a.id).sort()
  );
  const personalFolder = present(workspace.personal, "the personal folder");
  const peerFolders = present(workspace.peers, "the folders of the peers");
  const directories = await owner.step(
    "FILE_ARTIFACTS_READ_CHECK",
    async () => {
      const personal = (await stat(personalFolder)).isDirectory();
      const peers: boolean[] = [];
      for (const peer of peerFolders)
        peers.push((await stat(peer.path)).isDirectory());
      return { personal, peers };
    }
  );
  expect(directories.personal).toBe(true);
  for (const isDirectory of directories.peers) expect(isDirectory).toBe(true);
  await owner.step("FILE_ARTIFACTS_PREPARE", () =>
    writeFile(path.join(workspace.cwd, "보고서.md"), "# 등록 원문\n근거")
  );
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
  expect(malformedHttp).toMatchObject({
    status: 422,
    body: { error: { code: "invalid_input" } },
  });
  expect(
    answered(malformedMcp, 200, toolRefusalReplySchema).result.structuredContent
  ).toEqual(answered(malformedHttp, 422, orgToolErrorSchema));
  const registered = await t.request(
    "POST",
    "/api/tools/artifacts",
    input,
    headers
  );
  const artifact = answered(registered, 201, artifactSchema);
  expect(artifact.content).toBe("# 등록 원문\n근거");
  expect(artifact.file).toMatchObject({
    name: "보고서.md",
    path: "보고서.md",
    mediaType: "text/markdown",
  });
  await owner.step("FILE_ARTIFACTS_PREPARE", () =>
    writeFile(path.join(workspace.cwd, "보고서.md"), "변경")
  );
  const saved = answered(
    await t.request(
      "GET",
      `/api/organizations/${org.id}/artifacts/${artifact.id}`
    ),
    200,
    artifactSchema
  );
  expect(saved.content).toBe("# 등록 원문\n근거");
  await owner.step("FILE_ARTIFACTS_PREPARE", () =>
    rm(path.join(workspace.cwd, "보고서.md"))
  );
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
  expect(
    answered(replay, 200, toolReplySchema(orgTools.record_artifact.output))
      .result.structuredContent
  ).toEqual(artifact);
  // 반대 방향: MCP로 등록하고 원본을 지운 뒤 HTTP로 다시 부르면 같은 최초 결과다.
  await owner.step("FILE_ARTIFACTS_PREPARE", () =>
    writeFile(path.join(workspace.cwd, "mcp.md"), "# MCP 원문")
  );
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
  const recordedViaMcp = answered(
    viaMcp,
    200,
    toolReplySchema(orgTools.record_artifact.output)
  ).result.structuredContent;
  expect(recordedViaMcp).toMatchObject({
    title: "MCP 보고서",
    content: "# MCP 원문",
  });
  await owner.step("FILE_ARTIFACTS_PREPARE", () =>
    rm(path.join(workspace.cwd, "mcp.md"))
  );
  const viaHttp = await t.request(
    "POST",
    "/api/tools/artifacts",
    mcpInput,
    mcpHeaders
  );
  expect(answered(viaHttp, 201, artifactSchema)).toEqual(recordedViaMcp);
  const other = await t.request(
    "POST",
    "/api/tools/artifacts",
    { ...input, title: "다른 입력" },
    headers
  );
  expect(other).toMatchObject({
    status: 409,
    body: { error: { code: "idempotency_conflict" } },
  });
  await owner.step("FILE_ARTIFACTS_PREPARE", async () => {
    await writeFile(path.join(t.dataDir, "outside.txt"), "외부 자료");
    await symlink(
      path.join(t.dataDir, "outside.txt"),
      path.join(workspace.cwd, "link.txt")
    );
    await mkdir(path.join(workspace.cwd, "directory"));
  });
  // 거부 응답만 보고 에이전트가 원인을 가른다. 이유마다 코드가 다르고 고칠 방법을 담은 문장이 붙는다.
  // 거부는 서로 독립이라(어느 것도 상태를 바꾸지 않는다) 소유한 요청을 함께 보내고 한 단계로 기다린다. 답마다 경로를 붙여 비교한다.
  const refusals = [
    // 작업 폴더(shared)에서 세 칸 올라가면 데이터 폴더의 outside.txt다.
    ["../../../outside.txt", "path_outside_folder"],
    // 작업 폴더 밖은 거기 무엇이 있든 같은 응답이다.
    ["../outside.txt", "path_outside_folder"],
    [path.join(t.dataDir, "missing.txt"), "path_outside_folder"],
    [path.join(t.dataDir, "outside.txt"), "path_outside_folder"],
    ["missing.txt", "file_not_found"],
    ["shared/보고서.md", "file_not_found"],
    ["link.txt", "path_outside_folder"],
    ["directory", "not_regular_file"],
  ] as const;
  const refused = await allOwned(
    refusals.map(async ([invalid]) => {
      const result = await t.tool(request.access.token, "POST", "/artifacts", {
        ...input,
        path: invalid,
      });
      return [invalid, result];
    })
  );
  // 오류에는 code와 사람이 읽는 안내 글(message)만 있다.
  expect(refused).toEqual(
    refusals.map(([invalid, code]) => [
      invalid,
      { status: 422, body: { error: { code, message: expect.any(String) } } },
    ])
  );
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
  const refusedHttp = await t.tool(request.access.token, "POST", "/artifacts", {
    ...input,
    path: "missing.txt",
  });
  expect(
    answered(refusedMcp, 200, toolRefusalReplySchema).result.structuredContent
  ).toEqual(answered(refusedHttp, 422, orgToolErrorSchema));
  expect(refusedHttp).toEqual({
    status: 422,
    body: { error: { code: "file_not_found", message: expect.any(String) } },
  });
  // NUL이 든 경로는 파일 시스템에 닿기 전에 입력 계약에서 거부한다.
  expect(
    await t.tool(request.access.token, "POST", "/artifacts", {
      ...input,
      path: "a\u0000b.txt",
    })
  ).toMatchObject({
    status: 422,
    body: { error: { code: "invalid_input" } },
  });
  // 작업 폴더 안을 가리키는 절대 경로는 받고, 원래 경로는 작업 폴더 기준으로 남긴다.
  await owner.step("FILE_ARTIFACTS_PREPARE", () =>
    writeFile(path.join(workspace.cwd, "절대.md"), "절대 경로 본문")
  );
  const absolute = await t.tool(request.access.token, "POST", "/artifacts", {
    ...input,
    path: path.join(workspace.cwd, "절대.md"),
  });
  expect(answered(absolute, 201, artifactSchema)).toMatchObject({
    content: "절대 경로 본문",
    file: { name: "절대.md", path: "절대.md" },
  });
  await owner.step("FILE_ARTIFACTS_PREPARE", async () => {
    await writeFile(
      path.join(workspace.cwd, "data.bin"),
      Buffer.from([0, 255, 1])
    );
    await link(
      path.join(t.dataDir, "outside.txt"),
      path.join(workspace.cwd, "hardlink.txt")
    );
  });
  const hardlink = await t.tool(request.access.token, "POST", "/artifacts", {
    ...input,
    path: "hardlink.txt",
  });
  expect(hardlink).toMatchObject({
    status: 422,
    body: { error: { code: "hard_link_refused" } },
  });
  await owner.step("FILE_ARTIFACTS_PREPARE", () =>
    writeFile(path.join(workspace.cwd, "empty.txt"), "")
  );
  const empty = await t.tool(request.access.token, "POST", "/artifacts", {
    ...input,
    path: "empty.txt",
  });
  expect(answered(empty, 201, artifactSchema)).toMatchObject({
    format: "text",
    content: "",
    file: { size: 0 },
  });
  const binary = await t.tool(request.access.token, "POST", "/artifacts", {
    ...input,
    path: "data.bin",
  });
  expect(answered(binary, 201, artifactSchema)).toMatchObject({
    format: "binary",
    content: "",
    file: { size: 3 },
  });
  const submitted = await t.tool(request.access.token, "POST", "/results", {
    summary: "검증 완료",
    artifactIds: [artifact.id],
  });
  answered(submitted, 201, orgTools.submit_result.output);
  gate.open();
  await t.drain();
  await t.stopServer();
  await owner.step("FILE_ARTIFACTS_PREPARE", () =>
    removeFolder(path.dirname(workspace.cwd), { clock: realClock })
  );
  const restarted = await serveTest(owner, {
    db: t.db,
    dataDir: t.dataDir,
    runtime: agents.runtime,
  });
  const preserved = await restarted.request(
    "GET",
    `/api/organizations/${org.id}/artifacts/${artifact.id}`
  );
  expect(answered(preserved, 200, artifactSchema).content).toBe(
    "# 등록 원문\n근거"
  );
  const nextRequests: RunRequest[] = [];
  agents.queue(org.lead.id, (r) => {
    nextRequests.push(r);
    return idle;
  });
  const message = await restarted.request(
    "POST",
    `/api/organizations/${org.id}/messages`,
    { body: "폴더 다시 준비" }
  );
  answered(message, 201, conversationMessageSchema);
  await restarted.drain();
  const nextWorkspace = present(
    only(nextRequests, "the request after the restart").workspace,
    "the workspace of the request"
  );
  const nextPersonal = present(nextWorkspace.personal, "the personal folder");
  const restartedDirectories = await owner.step(
    "FILE_ARTIFACTS_READ_CHECK",
    async () => ({
      cwd: (await stat(nextWorkspace.cwd)).isDirectory(),
      personal: (await stat(nextPersonal)).isDirectory(),
    })
  );
  expect(restartedDirectories.cwd).toBe(true);
  expect(restartedDirectories.personal).toBe(true);
});

it("starts and serves other organizations when one organization's folder path is broken, and repairs it on that organization's next run", async () => {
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
  await owner.step("FILE_ARTIFACTS_PREPARE", async () => {
    await removeFolder(brokenShared, { clock: realClock });
    await writeFile(brokenShared, "폴더 자리에 놓인 파일");
  });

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
    answered(res, 201, conversationMessageSchema);
  };
  const runsOf = async (orgId: string) =>
    answered(
      await restarted.request("GET", `/api/organizations/${orgId}/runs`),
      200,
      runSummaryListSchema
    );
  const healthyRequests: RunRequest[] = [];
  agents.queue(healthy.lead.id, (r) => {
    healthyRequests.push(r);
    return idle;
  });
  await say(healthy.id, "정상 조직 실행");
  await restarted.drain();
  const healthyDirectory = await owner.step("FILE_ARTIFACTS_READ_CHECK", () =>
    stat(cwdOf(healthyRequests)).then((info) => info.isDirectory())
  );
  expect(healthyDirectory).toBe(true);

  await say(broken.id, "고장 조직 실행");
  await restarted.drain();
  expect((await runsOf(broken.id))[0]?.status).toBe("failed");

  await owner.step("FILE_ARTIFACTS_PREPARE", () => rm(brokenShared));
  const repairedRequests: RunRequest[] = [];
  agents.queue(broken.lead.id, (r) => {
    repairedRequests.push(r);
    return idle;
  });
  await say(broken.id, "경로를 고친 뒤 실행");
  await restarted.drain();
  const repairedDirectory = await owner.step("FILE_ARTIFACTS_READ_CHECK", () =>
    stat(cwdOf(repairedRequests)).then((info) => info.isDirectory())
  );
  expect(repairedDirectory).toBe(true);
});
