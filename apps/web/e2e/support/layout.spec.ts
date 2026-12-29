import { present } from "@babojubot/contracts/testing";
import { expect, type Locator } from "@playwright/test";
import { briefExpect } from "./brief-expect.ts";
import { detailOf } from "./failure-of.ts";
import {
  expectNoHorizontalOverflow,
  LayoutFailure,
  settled,
  settledBoxes,
  type LayoutFailureDetail,
  type Shown,
} from "./layout.ts";
import { test } from "./owner.ts";
import { routeWork } from "./route-work.ts";

const box = (top: number, id = "box") =>
  `<style>body { margin: 0 }</style><div id="${id}" style="position: absolute; top: ${top}px; left: 0; width: 10px; height: 10px"></div>`;
const boxAt = (y: number) => ({ x: 0, y, width: 10, height: 10 });

/** 끝나지 않을 기다림을 짧은 상한으로 돌려 그 실패를 본다. */
const failure = async <C extends LayoutFailureDetail["code"]>(
  waiting: Promise<unknown>,
  code: C
) =>
  detailOf(
    await waiting.then(
      () => undefined,
      (error: unknown) => error
    ),
    LayoutFailure,
    code
  );

const still = async (at: Locator) => ({
  value: present(
    await at.evaluate((el) =>
      el instanceof HTMLElement
        ? {
            top: el.offsetTop,
            applied: document.querySelector("#applied") !== null,
          }
        : undefined
    ),
    "the HTML element to read"
  ),
});

test("a value read while the action's response is held is never given back", async ({
  page,
  owner,
}) => {
  const routes = routeWork(owner, page, "the held change");
  const held = routes.hold();
  const asked = owner.signal();
  await page.route("/", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: `${box(10)}<script>
        fetch("/change").then(() => {
          document.querySelector("#box").style.top = "50px";
          document.body.insertAdjacentHTML("beforeend", '<p id="applied">changed</p>');
        });
      </script>`,
    })
  );
  await page.route(
    "/change",
    routes.handler(async (route) => {
      asked.fire();
      await held.released();
      await route.fulfill({ body: "changed" });
    })
  );
  await page.goto("/");
  await owner.wait(asked.arrived, "WEB_ROUTE_ARRIVED");

  const at = page.locator("#box");
  const shown = [{ at: page.locator("#applied"), count: 1 }] as const;
  let reads = 0;
  const read = () => {
    reads++;
    return still(at);
  };
  await failure(settled({ shown, read }, briefExpect), "NOT_SHOWN");
  expect(reads).toBe(0);
  held.release();
  expect(await settled({ shown, read })).toEqual({ top: 50, applied: true });
  expect(await settledBoxes({ shown, of: [at] })).toEqual([boxAt(50)]);
});

test("each way a layout wait ends without a value has its own code", async ({
  page,
}) => {
  await page.setContent(
    `${box(10)}${box(20, "hidden")}<p id="applied">applied</p><div class="many"></div><div class="many"></div>
     <div style="width: 5000px; height: 1px"></div>`
  );
  await page.locator("#hidden").evaluate((el) => (el.style.display = "none"));
  const applied = page.locator("#applied");
  const shown = [{ at: applied, count: 1 }] as const;
  const at = page.locator("#box");
  let reads = 0;
  const [missing, other, unrendered, unheld, absent, many, wide] =
    await Promise.all([
      failure(
        settled(
          {
            shown: [...shown, { at: page.locator("#never"), count: 1 }],
            read: () => {
              reads++;
              return still(at);
            },
          },
          briefExpect
        ),
        "NOT_SHOWN"
      ),
      failure(
        settledBoxes(
          { shown: [{ at: applied, text: "not applied" }], of: [at] },
          briefExpect
        ),
        "NOT_SHOWN"
      ),
      failure(
        settledBoxes({ shown, of: [page.locator("#hidden")] }, briefExpect),
        "UNREADABLE"
      ),
      failure(
        settledBoxes(
          { shown, of: [at], holds: ([{ y }]) => y > 10 },
          briefExpect
        ),
        "NOT_HELD"
      ),
      failure(
        settledBoxes({ shown, of: [page.locator("#never")] }, briefExpect),
        "NOT_HELD"
      ),
      failure(
        settledBoxes({ shown, of: [page.locator(".many")] }, briefExpect),
        "NOT_HELD"
      ),
      failure(expectNoHorizontalOverflow(page, shown, briefExpect), "NOT_HELD"),
    ]);
  expect(reads).toBe(0);
  expect(missing.at).toBe(String(page.locator("#never")));
  expect(other.at).toBe(String(applied));
  expect(unrendered.unread).toBe("unrendered");
  expect(unheld.last).toEqual([[boxAt(10)]]);
  expect(absent.last).toEqual([[]]);
  expect(many.last).toEqual([[expect.anything(), expect.anything()]]);
  expect(wide.last).toEqual({
    drawn: 5000,
    window: present(page.viewportSize(), "the size of the window").width,
  });
});

test("a signal that is in the page but hidden is not on screen", async ({
  page,
}) => {
  await page.setContent(
    `${box(10)}<p id="applied" data-state="done" style="display: none">applied</p>`
  );
  const applied = page.locator("#applied");
  const of = [page.locator("#box")] as const;
  const signals: Shown[] = [
    { at: applied, count: 1 },
    { at: applied, text: "applied" },
    { at: applied, attribute: ["data-state", "done"] },
  ];
  const hidden = await Promise.all(
    signals.map((signal) =>
      failure(settledBoxes({ shown: [signal], of }, briefExpect), "NOT_SHOWN")
    )
  );
  expect(hidden.map(({ at }) => at)).toEqual(
    signals.map(() => String(applied))
  );
  await settledBoxes({ shown: [{ at: applied, count: 0 }], of });

  await applied.evaluate((el) => (el.style.display = "block"));
  for (const signal of signals)
    expect(await settledBoxes({ shown: [signal], of })).toEqual([boxAt(10)]);
});

test("a finite effect on the element or its ancestor holds the reading until it ends, and an endless, paused or unrelated one does not", async ({
  page,
}) => {
  await page.setContent(
    `<div id="parent">${box(10)}</div><div id="elsewhere">shown</div>`
  );
  const shown = [{ at: page.locator("#elsewhere"), count: 1 }] as const;
  const of = [page.locator("#box")] as const;
  // 시험이 끝낼 때까지 도는 효과다. 도는 동안에는 자리가 100px 아래에 있다.
  const moved = [{ translate: "0 100px" }, { translate: "0 100px" }];
  await page.locator("#parent").evaluate((el, frames) => {
    el.animate(frames, { id: "finite", duration: 1e9 });
    el.animate(frames, { duration: 1, delay: 1e9 }).pause();
  }, moved);
  await page.locator("#box").evaluate((el) =>
    el.animate([{ opacity: 0 }, { opacity: 1 }], {
      duration: 1_000,
      iterations: Infinity,
    })
  );
  await page
    .locator("#elsewhere")
    .evaluate((el, frames) => el.animate(frames, { duration: 1e9 }), moved);
  const { unread } = await failure(
    settledBoxes({ shown, of }, briefExpect),
    "UNREADABLE"
  );
  expect(unread).toBe("moving");
  await page.evaluate(() => {
    for (const each of document.getAnimations())
      if (each.id === "finite") each.finish();
  });
  expect(await settledBoxes({ shown, of })).toEqual([boxAt(10)]);
});

test("a failure other than the wait's own is thrown as it is", async ({
  context,
}) => {
  const closed = await context.newPage();
  await closed.setContent(box(10));
  const at = closed.locator("#box");
  const broken = new TypeError("the relation cannot be judged");
  const shown = [{ at, count: 1 }] as const;
  await expect(
    settledBoxes({
      shown,
      of: [at],
      holds: () => {
        throw broken;
      },
    })
  ).rejects.toBe(broken);
  await closed.close();
  const thrown: unknown = await settledBoxes({ shown, of: [at] }).then(
    () => undefined,
    (error: unknown) => error
  );
  expect(thrown).toBeInstanceOf(Error);
  expect(thrown).not.toBeInstanceOf(LayoutFailure);
});
