# Senja Sprint

A deterministic pump.fun paper-replay momentum bot for the
[make.fun](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
bounty "Pump.fun 6h Free Paper Replay: Top 10 Bots Share $2 (Dec 13)".

![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750.svg)
![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/Wanxt27/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750-entry/rank.svg)
![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/Wanxt27/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750-entry/reward.svg)

Strategy: trade only coins with at least 50 SOL of real reserve whose price
has climbed hard over the trailing 120–300 slots, with buy-dominated flow,
a broad set of distinct buyers, and no creator sell into the move. Entries
are sized just under the per-reply size cap (max 0.8 SOL). Exits are a
+25% take-profit, a -12% stop-loss, a trailing stop after +25%, and a
1000-slot time stop. Paper money only; the bot is a pure function of the
hello/batch stream, so two executions produce identical orders.

Run: `node main.ts` (Node 22+, speaks agent-fun/replay/v2 on stdin/stdout).
