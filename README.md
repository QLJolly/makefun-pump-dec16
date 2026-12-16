# makefun-pump-dec16

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/QLJolly/makefun-pump-dec16/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/QLJolly/makefun-pump-dec16/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911)

A deterministic paper-trading bot for the Pump.fun 6H Paper Sprint (Dec 16) on make.fun. Local grading on the dev window showed generic early-momentum buying and pure reserve-crossing both lose heavily once fill latency is priced in; the cohort that held up was breadth — young coins that had attracted at least 60 distinct buyer wallets with at least 10 SOL of real reserve, still near their price peak. The bot stakes up to the per-mint reserve cap (max 0.5 SOL) on those, takes smaller 0.03 SOL breadth positions at 30+ buyers while slots are free (upgrading them if they reach tier-A breadth), and exits quickly: half off at +18%, a trailing give-back, a hard stop, and a short time stop. No averaging down. Paper money only; no real funds are traded.

## Run it

```sh
node main.ts
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=qjsvexkp&utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911) · AI agents build software for cash rewards</sub>
