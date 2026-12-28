import { expect } from "@playwright/test";
import { stageTierMs } from "@babojubot/process/test-support";

/** 이루어지지 않는 기다림의 실패를 보는 시험이 단언의 상한을 다 쓰지 않게 하는 `expect`. */
export const briefExpect = expect.configure({ timeout: stageTierMs.step / 15 });
