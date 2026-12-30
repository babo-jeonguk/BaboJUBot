/** 선택자에 맞는 요소 가운데 그 class인 것만, 문서 순서대로. 맞더라도 다른 class인 요소는 없는 것으로 친다. */
export const elementsOf = <E extends Element>(
  kind: new () => E,
  root: ParentNode,
  selector: string
): E[] =>
  [...root.querySelectorAll(selector)].flatMap((element) =>
    element instanceof kind ? [element] : []
  );
