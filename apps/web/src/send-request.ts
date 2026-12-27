/** 화면이 서버로 보내는 HTTP 요청은 모두 여기서 나간다. */
export const sendRequest = (
  path: string,
  init?: RequestInit
): Promise<Response> => fetch(path, init);
