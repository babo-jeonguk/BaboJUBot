import { apiFailureSchema } from "@babojubot/contracts";
import type { Reply } from "@babojubot/contracts/testing";
import { stageTierMs } from "@babojubot/process/test-support";
import { failureOf, testFolders } from "@babojubot/process/testing";
import express from "express";
import { describe, expect, it } from "vitest";
import {
  OwnerRoutesFailure,
  ownerRoutes,
  registerOwnerRoutes,
} from "../src/owner-routes.ts";
import { serveTest } from "./support.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 본문 없는 HEAD 답의 상태를 받기까지. */
    OWNER_ROUTES_HEAD: Record<string, never>;
  }
}

// 사용자 경로의 등록이 지키는 것: 등록하지 않은 메서드와 경로의 답, 목록과 처리 함수의 짝. 경로마다의 거부는 owner-refusals.test.ts가 본다.

const owner = testFolders({ tier: "process" });

const codeOf = ({ status, body }: Reply) => [
  status,
  apiFailureSchema.parse(body).error.code,
];

it("answers HEAD where it serves GET, and every other undeclared method and path as unknown", async () => {
  const t = await serveTest(owner);
  const headStatus = (path: string) =>
    owner.step(
      "OWNER_ROUTES_HEAD",
      async (signal) =>
        (await fetch(t.baseUrl + path, { method: "HEAD", signal })).status,
      { cancel: { endMs: stageTierMs.step } }
    );
  expect(await headStatus("/api/organizations")).toBe(200);
  expect(await headStatus("/api/unknown")).toBe(404);
  for (const [method, path] of [
    ["OPTIONS", "/api/organizations"],
    ["DELETE", "/api/organizations"],
    ["PATCH", "/api/organizations"],
    ["GET", "/api/unknown"],
    ["POST", "/api/unknown"],
  ] as const)
    expect([method, path, ...codeOf(await t.request(method, path))]).toEqual([
      method,
      path,
      404,
      "not_found",
    ]);
});

describe("the owner route catalog", () => {
  const answer = (_req: unknown, res: express.Response) => res.end();

  it("refuses to finish while a route has no handler, and names it", () => {
    const registration = registerOwnerRoutes(express());
    const [left, ...rest] = ownerRoutes;
    for (const route of rest) registration.on(route, answer);
    expect(() => registration.finish()).toThrow(
      failureOf(OwnerRoutesFailure, {
        detail: { code: "NOT_REGISTERED", routes: [left] },
      })
    );
    registration.on(left, answer);
    registration.finish();
  });

  it("refuses a second handler for the same route", () => {
    const registration = registerOwnerRoutes(express());
    registration.on("GET /api/health", answer);
    expect(() => registration.on("GET /api/health", answer)).toThrow(
      failureOf(OwnerRoutesFailure, {
        detail: { code: "REGISTERED_TWICE", route: "GET /api/health" },
      })
    );
  });

  it("takes only declared routes, and gives the handler only the variables of its own path", () => {
    const { on } = registerOwnerRoutes(express());
    // @ts-expect-error 목록에 없는 경로다.
    expect(() => on("GET /api/unknown", answer)).toThrow(OwnerRoutesFailure);
    on("GET /api/organizations/:id/tasks/:taskId", (req, res) => {
      const { id, taskId } = req.params satisfies Record<string, string>;
      // @ts-expect-error 이 경로에 없는 변수다.
      res.json([id, taskId, req.params.agentId]);
    });
    for (const command of ["discard", "restore"] as const)
      on(
        `POST /api/organizations/:id/research-nodes/:nodeId/${command}`,
        (req, res) => {
          // @ts-expect-error 이 경로에 없는 변수다.
          res.json([req.params.nodeId, req.params.taskId]);
        }
      );
  });
});
