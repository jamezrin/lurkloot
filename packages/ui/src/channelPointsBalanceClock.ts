import { useEffect, useState } from "react";
import { nextChannelPointsBalanceChange } from "@lurkloot/shared/channelPointsBalances";
import type { ChannelPointsBalances } from "@lurkloot/shared/models";

// Re-renders when a balance on screen starts to show its age, and as that age
// moves on. The popup keeps an unchanged snapshot's identity, or the last one
// while no new one can be read, and then does not re-render by itself.
export function useChannelPointsBalanceClock(balances: ChannelPointsBalances | undefined): void {
  const [changes, setChanges] = useState(0);
  const change = nextChannelPointsBalanceChange(balances, Date.now());
  useEffect(() => {
    if (change === undefined) return;
    // `changes` is a dependency so a timer that fired early schedules again.
    void changes;
    const handle = setTimeout(
      () => setChanges((count) => count + 1),
      Math.max(0, change - Date.now()),
    );
    return () => clearTimeout(handle);
  }, [change, changes]);
}
