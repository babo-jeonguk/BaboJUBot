import type { QueryClient, QueryKey, Updater } from "@tanstack/react-query";

/**
 * 화면이 변경 응답을 캐시에 쓰는 곳은 모두 이것을 거친다.
 * 변경 시작(`onMutate`)이 아니라 응답을 반영하는 이 시점에 취소해야 그 사이 출발한 조회도 막는다. 취소된 조회의 결과는 조회 함수가 signal을 쓰지 않아도 버려진다.
 * 막는 것은 먼저 출발한 조회의 늦은 덮어쓰기뿐이고, 변경 응답끼리의 순서나 서버의 새 Event와의 경합은 다루지 않는다.
 */
export async function writeMutationResult<T>(
  queryClient: QueryClient,
  queryKey: QueryKey,
  updater: Updater<T | undefined, T | undefined>
): Promise<void> {
  await queryClient.cancelQueries({ queryKey, exact: true });
  queryClient.setQueryData<T>(queryKey, updater);
}
