/** 그 ID의 칸으로 포커스를 옮긴다. 화면에 없으면 그대로 둔다. */
export const focusField = (id: string) => document.getElementById(id)?.focus();
