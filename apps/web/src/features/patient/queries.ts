"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { api } from "../../lib/api";
import { useSession } from "../../lib/session";
import { clinicSchema } from "../../lib/types";
import { conversationsSchema, faqSchema } from "./contracts";

export function useClinic() {
  const { actor } = useSession();
  return useQuery({
    queryKey: [actor.userId, "clinic"],
    queryFn: async ({ signal }) => clinicSchema.parse(await api("/clinic", { signal })),
    staleTime: 60_000,
  });
}

export function useFaq() {
  const { actor } = useSession();
  return useQuery({
    queryKey: [actor.userId, "faqs"],
    queryFn: async ({ signal }) => faqSchema.parse(await api("/clinic/faqs", { signal })).faqs,
    staleTime: 60_000,
  });
}

export const patientChannelName = "smartclinic-patient-state-v1";

export function useConversations() {
  const { actor } = useSession();
  const client = useQueryClient();
  const [rechecking, setRechecking] = useState(false);
  const result = useQuery({
    queryKey: [actor.userId, "conversations"],
    queryFn: async ({ signal }) => conversationsSchema.parse(await api("/conversations", { signal })),
    staleTime: 0,
    refetchOnWindowFocus: "always",
    refetchInterval: 15_000,
  });
  useEffect(() => {
    const channel = typeof BroadcastChannel !== "undefined" ? new BroadcastChannel(patientChannelName) : null;
    let active = true;
    const listener = (event: MessageEvent<unknown>) => {
      if (event.data !== "changed") return;
      setRechecking(true);
      void client.invalidateQueries({ queryKey: [actor.userId, "conversations"] }).finally(() => {
        if (active) setRechecking(false);
      });
    };
    channel?.addEventListener("message", listener);
    return () => {
      active = false;
      channel?.close();
    };
  }, [actor.userId, client]);
  return { ...result, rechecking };
}
