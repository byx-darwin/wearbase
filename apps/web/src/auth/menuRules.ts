import { useQuery } from "@tanstack/react-query";
import { listMenuRules } from "../api/menuRules";
import { useSessionQueryKey } from "./queryKeys";

export function useMenuRulesKey() {
  return useSessionQueryKey(["menu-rules"]);
}

export function useMenuRules() {
  const key = useMenuRulesKey();
  return useQuery({
    queryKey: key,
    queryFn: () => listMenuRules(),
    retry: false,
    staleTime: 30_000,
    refetchOnMount: false,
    refetchOnReconnect: false,
    retryOnMount: false,
  });
}
