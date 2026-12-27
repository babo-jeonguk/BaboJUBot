import type { JSHandle, Page } from "@playwright/test";
import { settled, type AllShown, type Reading } from "./layout.ts";

/** `fg`·`bg`는 겹쳐 그린 뒤의 글자·배경 색(sRGB)이다. */
export type LowContrast = {
  text: string;
  ratio: number;
  required: number;
  fg: string;
  bg: string;
  fontSize: string;
};

/** 화면 안에서 움직임을 읽는 함수. */
export type ReadAnimations = () => Animation[];

/**
 * 화면에 보이는 글자의 대비를 잰다(WCAG 2.2 1.4.3). 글자 색 투명도·조상 배경 겹침·조상 `opacity`를 반영하고, canvas로 sRGB로 바꿔 oklch 같은 계산 색도 잰다.
 * `sr-only`·`aria-hidden`·비활성 칸, 배경이 그림·그라데이션인 글자, 잘림을 알리려 흐리게 덮은(mask) 글자는 재지 않는다.
 * 이번 동작의 결과(`shown`)가 나타난 뒤에 재고, 조상이 아닌 다른 층이 위에 덮은 색(선택 강조 막 같은 것)은 반영하지 않는다.
 */
export async function lowContrastTexts(
  page: Page,
  shown: AllShown,
  animations?: JSHandle<ReadAnimations>
): Promise<LowContrast[]> {
  const read =
    animations ??
    (await page.evaluateHandle(
      (): ReadAnimations => () => document.getAnimations()
    ));
  return settled({ shown, read: () => read.evaluate(measuredContrast) });
}

/** 화면 안에서 돈다. 움직임을 보는 것과 색을 재는 것이 한 번의 읽기라, 그 사이에 시작한 효과의 중간 색을 재지 않는다. */
function measuredContrast(
  readAnimations: ReadAnimations
): Reading<LowContrast[]> {
  const moving = readAnimations().some(
    (a) =>
      a.playState === "running" &&
      a.effect?.getComputedTiming().iterations !== Infinity
  );
  if (moving) return { unread: "moving" };
  type RGBA = [number, number, number, number];
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 1;
  const ctx = canvas.getContext("2d", { willReadFrequently: true })!;
  const rgba = (css: string): RGBA => {
    ctx.clearRect(0, 0, 1, 1);
    ctx.fillStyle = "#000";
    ctx.fillStyle = css;
    ctx.fillRect(0, 0, 1, 1);
    const [r, g, b, a] = ctx.getImageData(0, 0, 1, 1).data;
    return [r!, g!, b!, a! / 255];
  };
  const over = (top: RGBA, under: RGBA): RGBA => {
    const a = top[3];
    return [
      top[0] * a + under[0] * (1 - a),
      top[1] * a + under[1] * (1 - a),
      top[2] * a + under[2] * (1 - a),
      1,
    ];
  };
  const mix = (a: RGBA, b: RGBA, t: number): RGBA => [
    a[0] * t + b[0] * (1 - t),
    a[1] * t + b[1] * (1 - t),
    a[2] * t + b[2] * (1 - t),
    1,
  ];
  const luminance = ([r, g, b]: RGBA) => {
    const lin = (c: number) => {
      const s = c / 255;
      return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    };
    return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
  };
  const ratio = (a: RGBA, b: RGBA) => {
    const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
    return (hi! + 0.05) / (lo! + 0.05);
  };
  const rgbText = (c: RGBA) =>
    `rgb(${c
      .slice(0, 3)
      .map((v) => Math.round(v))
      .join(",")})`;

  const out = new Map<string, LowContrast>();
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const text = node.textContent?.trim();
    const el = node.parentElement;
    if (!text || !el) continue;
    if (
      el.closest(
        '[aria-hidden="true"], option, :disabled, [aria-disabled="true"]'
      )
    )
      continue;
    if (!el.checkVisibility({ visibilityProperty: true })) continue;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 1 || rect.height <= 1) continue;
    const chain: Element[] = [];
    for (let e: Element | null = el; e; e = e.parentElement) chain.unshift(e);
    const styles = chain.map((e) => getComputedStyle(e));
    if (
      styles.some(
        (s) =>
          s.backgroundImage !== "none" ||
          (s.maskImage && s.maskImage !== "none") ||
          s.clip === "rect(0px, 0px, 0px, 0px)"
      )
    )
      continue;
    const backdrop: RGBA[] = [[255, 255, 255, 1]];
    for (const s of styles)
      backdrop.push(over(rgba(s.backgroundColor), backdrop.at(-1)!));
    const own = styles.at(-1)!;
    let fg = over(rgba(own.color), backdrop.at(-1)!);
    let bg = backdrop.at(-1)!;
    for (let i = styles.length - 1; i >= 0; i--) {
      const o = Number(styles[i]!.opacity);
      if (o < 1) {
        fg = mix(fg, backdrop[i]!, o);
        bg = mix(bg, backdrop[i]!, o);
      }
    }
    const size = parseFloat(own.fontSize);
    const bold = Number(own.fontWeight) >= 700;
    const required = size >= 24 || (bold && size >= 18.66) ? 3 : 4.5;
    const measured = ratio(fg, bg);
    if (measured + 0.005 >= required) continue;
    const key = `${text.slice(0, 40)}|${rgbText(fg)}|${rgbText(bg)}`;
    if (!out.has(key))
      out.set(key, {
        text: text.slice(0, 60),
        ratio: Math.round(measured * 100) / 100,
        required,
        fg: rgbText(fg),
        bg: rgbText(bg),
        fontSize: own.fontSize,
      });
  }
  return { value: [...out.values()] };
}
