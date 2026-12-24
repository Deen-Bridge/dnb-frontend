"use client";
/**
 * useEmergencyBroadcast — data hook for the emergency-broadcast quick-action (#307).
 * ---------------------------------------------------------------------------
 * Loads the currently active emergency broadcast via the backend service in
 * `lib/actions/admin-emergency-broadcast` and exposes the immediate `send` /
 * `clear` mutations the admin quick-action page uses, so the page and the
 * learner-side `EmergencyBroadcastBanner` drive one code path and stay
 * consistent within a session.
 *
 * The active read is **public** (the banner reads it for any visitor), so this
 * hook fetches it for everyone — unlike `useMaintenanceMode`, which only fetches
 * for admins. Sending/clearing is still an admin-only surface (the page is
 * wrapped in `AdminTierGuard`); this hook does not itself gate the mutations.
 */
import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";
import {
  getActiveEmergencyBroadcast,
  sendEmergencyBroadcast,
  clearEmergencyBroadcast,
} from "@/lib/actions/admin-emergency-broadcast";

export default function useEmergencyBroadcast() {
  const [broadcast, setBroadcast] = useState(null);
  const [isLoading, setIsLoading] = useState(true);
  const [isSending, setIsSending] = useState(false);
  const [isUnavailable, setIsUnavailable] = useState(false);
  const [error, setError] = useState(null);

  const refresh = useCallback(async () => {
    setError(null);
    try {
      const data = await getActiveEmergencyBroadcast();
      setIsUnavailable(data?.available === false);
      setBroadcast(data?.broadcast ?? null);
      return data?.broadcast ?? null;
    } catch (err) {
      if (err?.response?.status === 503 || err?.response?.data?.available === false) {
        setIsUnavailable(true);
      }
      setError(err?.message || "Failed to load emergency broadcast");
      return null;
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      setIsLoading(true);
      setError(null);
      try {
        const data = await getActiveEmergencyBroadcast();
        if (!cancelled) {
          setIsUnavailable(data?.available === false);
          setBroadcast(data?.broadcast ?? null);
        }
      } catch (err) {
        if (!cancelled) {
          if (err?.response?.status === 503 || err?.response?.data?.available === false) {
            setIsUnavailable(true);
          }
          setError(err?.message || "Failed to load emergency broadcast");
        }
      } finally {
        if (!cancelled) setIsLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  /**
   * Immediately send an emergency broadcast. Surfaces success/failure via toast
   * and re-throws on failure so the caller can keep its confirm dialog open.
   *
   * @param {{template: string, title: string, body?: string, etaAt?: string|null, affectedAreas?: string[]}} payload
   */
  const send = useCallback(
    async (payload) => {
      setIsSending(true);
      try {
        const { broadcast: next } = await sendEmergencyBroadcast({
          ...payload,
          ...(broadcast ? { replaceActive: true, expectedVersion: broadcast.version } : {}),
        });
        setIsUnavailable(false);
        setBroadcast(next);
        toast.success("Emergency broadcast sent — learners are seeing it now.");
        return next;
      } catch (err) {
        if (err?.response?.status === 503) setIsUnavailable(true);
        toast.error(err?.message || "Couldn't send the emergency broadcast");
        throw err;
      } finally {
        setIsSending(false);
      }
    },
    [broadcast]
  );

  /** Resolve / dismiss the active emergency broadcast. */
  const clear = useCallback(async () => {
    setIsSending(true);
    try {
      await clearEmergencyBroadcast({
        ...(broadcast?.version !== undefined ? { expectedVersion: broadcast.version } : {}),
        ...(broadcast?.id ? { expectedId: broadcast.id } : {}),
      });
      setBroadcast(null);
      toast.success("Emergency broadcast resolved.");
      return null;
    } catch (err) {
      if (err?.response?.status === 503) setIsUnavailable(true);
      toast.error(err?.message || "Couldn't resolve the emergency broadcast");
      throw err;
    } finally {
      setIsSending(false);
    }
  }, [broadcast]);

  return {
    broadcast,
    isLoading,
    isSending,
    isUnavailable,
    error,
    send,
    clear,
    refresh,
  };
}
