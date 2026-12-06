"use client";

// Tells the background board which provider holds the title of the answer on screen.
import { useEffect } from "react";
import { signalBoard } from "@/lib/board-signal";

export function BoardTarget({ holder, label }: { holder: string; label: string | null }) {
  useEffect(() => {
    signalBoard({ kind: "target", target: { holder, label } });
    return () => signalBoard({ kind: "target", target: null });
  }, [holder, label]);
  return null;
}
