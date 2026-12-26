import { hasErrorCode } from "@babojubot/contracts/failure";

const connectionLost = hasErrorCode(
  "ECONNREFUSED",
  "EADDRNOTAVAIL",
  "ECONNRESET",
  "EPIPE",
  "UND_ERR_SOCKET"
);

/** 모델 서버가 답한 상태. 연결하지 못했거나 답이 도중에 끊기면 0이고, 그 밖의 실패는 이 가짜 프로그램의 결함이라 던진다. */
export async function modelStatus(answer: Promise<Response>): Promise<number> {
  try {
    const response = await answer;
    await response.arrayBuffer();
    return response.status;
  } catch (error) {
    if (error instanceof Error && connectionLost(error.cause)) return 0;
    throw error;
  }
}
