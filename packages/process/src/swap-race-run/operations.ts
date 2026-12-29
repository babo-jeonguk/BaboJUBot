/** 대역이 알리는 파일 작업. `handle.stat`은 연 파일의 stat이고, `chdir` 말고 나머지는 `node:fs/promises`의 함수다. */
export const fileOperations = [
  "chdir",
  "handle.stat",
  "link",
  "lstat",
  "open",
  "readdir",
  "readlink",
  "rename",
  "stat",
  "unlink",
] as const;
export type FileOperation = (typeof fileOperations)[number];

/** 파일 작업 사이에 할 수 있는 `node:fs`의 동기 함수. 프로그램 띄우기(`exec`)도 할 수 있다. */
export const plannedFileActions = [
  "linkSync",
  "mkdirSync",
  "renameSync",
  "symlinkSync",
  "unlinkSync",
  "writeFileSync",
] as const;

/** 작업 앞과 뒤에 부르는 것. `before`가 던지면 진짜 작업은 돌지 않고 그 오류로 실패한다. */
type OperationWatch = {
  before?(on: FileOperation, target: unknown): void;
  after?(on: FileOperation, target: unknown): void;
};

let watch: OperationWatch = {};

/** 이 프로세스의 파일 작업을 지켜본다. 대역(`hooks.ts`)으로 가져온 것만 온다. */
export function watchOperations(given: OperationWatch) {
  watch = given;
}

/** 부르면 `double`이 답하는, `real`과 같은 형의 함수. */
const inPlaceOf = <F extends (...args: never[]) => unknown>(
  real: F,
  double: (...args: unknown[]) => unknown
): F =>
  new Proxy(real, {
    apply: (_real, _receiver, args: unknown[]) => double(...args),
  });

/** 진짜 함수를 받은 인수 그대로 부르고, 그 앞과 뒤를 알린다. */
export function reported<F extends (...args: never[]) => Promise<unknown>>(
  on: FileOperation,
  real: F
): F {
  const reporting = async (...args: unknown[]) => {
    const { before, after } = watch;
    before?.(on, args[0]);
    const result: unknown = await Reflect.apply(real, undefined, args);
    after?.(on, args[0]);
    return result;
  };
  return inPlaceOf(real, reporting);
}

/** 곧바로 끝나는 함수의 `reported`. */
export const reportedSync =
  <A extends unknown[]>(on: FileOperation, real: (...args: A) => void) =>
  (...args: A) => {
    const { before, after } = watch;
    before?.(on, args[0]);
    real(...args);
    after?.(on, args[0]);
  };
